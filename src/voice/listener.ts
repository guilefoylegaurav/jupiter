/** Decides, on this Mac, which audio is a request. Nothing here saves or sends sound. */
import type { KeywordSpotter, Stream, Vad } from "sherpa-onnx-node";

import { modelPath } from "./model-files.js";
import { CHUNK_SAMPLES, SAMPLE_RATE, type EndReason } from "./models.js";

const SPEECH_START_MS = 200;
const REQUEST_PAUSE_MS = 1_500;
const NO_SPEECH_MS = 6_000;
const LONGEST_REQUEST_MS = 60_000;

/** The spotter works in 40 ms frames, eight per decode. */
const FRAME_SAMPLES = 640;
const FRAMES_PER_DECODE = 8;
/** It reports the wake word this many frames after the start of the last sound, or later. */
const REPORT_DELAY_FRAMES = 2;
/** From the start of the last sound ("-er") to its end. */
const LAST_SOUND_MS = 200;
/** More than the spotter's delay, so words spoken meanwhile are kept, but nothing much older. */
const RECENT_MS = 600;
const RECENT_CHUNKS = Math.ceil(((RECENT_MS / 1_000) * SAMPLE_RATE) / CHUNK_SAMPLES);

/**
 * "Hey Jupiter" in the model's own word pieces. ":" is the boost; "#" is the threshold,
 * lower wakes more easily.
 */
const WAKE_WORD = "▁HE Y ▁JU P IT ER :2.0 #0.2";

export type ListenerEvent =
  { type: "wake" } | { type: "audio"; chunk: Float32Array } | { type: "end"; reason: EndReason };

type Listening = { elapsedMs: number; speechMs: number; silenceMs: number; spoke: boolean };
type Heard = { chunk: Float32Array; speech: boolean };

export class Listener {
  private stream: Stream;
  /** Both count from the start of the current stream. */
  private streamSamples = 0;
  private decodes = 0;
  /** The last moments at rest, kept only in memory. */
  private recent: Heard[] = [];
  private listening: Listening | null = null;

  private constructor(
    private readonly spotter: KeywordSpotter,
    private readonly vad: Vad,
    private readonly emit: (event: ListenerEvent) => void,
  ) {
    this.stream = spotter.createStream();
  }

  /** Loads the native library only here, so a broken install cannot stop typed commands. */
  static async open(emit: (event: ListenerEvent) => void): Promise<Listener> {
    const { default: sherpa } = await import("sherpa-onnx-node");
    const spotter = new sherpa.KeywordSpotter({
      featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
      modelConfig: {
        transducer: {
          encoder: modelPath("encoder.onnx"),
          decoder: modelPath("decoder.onnx"),
          joiner: modelPath("joiner.onnx"),
        },
        tokens: modelPath("tokens.txt"),
        numThreads: 1,
        provider: "cpu",
      },
      keywordsBuf: WAKE_WORD,
      keywordsBufSize: Buffer.byteLength(WAKE_WORD),
    });
    const vad = new sherpa.Vad(
      {
        sileroVad: {
          model: modelPath("silero_vad.onnx"),
          threshold: 0.5,
          minSpeechDuration: 0.1,
          minSilenceDuration: 0.1,
          windowSize: CHUNK_SAMPLES,
        },
        sampleRate: SAMPLE_RATE,
        numThreads: 1,
      },
      30,
    );
    return new Listener(spotter, vad, emit);
  }

  /** Time is counted in samples, so a slow computer cannot shorten the user's pause. */
  push(chunk: Float32Array): void {
    this.vad.acceptWaveform(chunk);
    // Only the live yes/no is used; finished segments would otherwise pile up.
    while (!this.vad.isEmpty()) this.vad.pop();

    const heard = { chunk, speech: this.vad.isDetected() };
    if (this.listening) this.listen(this.listening, heard);
    else this.rest(heard);
  }

  /** Forgets everything heard so far and waits for the wake word again. */
  reset(): void {
    if (this.streamSamples === 0 && !this.listening) return;
    this.listening = null;
    this.vad.reset();
    this.restart();
  }

  private restart(): void {
    this.recent = [];
    this.stream = this.spotter.createStream();
    this.streamSamples = 0;
    this.decodes = 0;
  }

  private rest(heard: Heard): void {
    this.recent.push(heard);
    if (this.recent.length > RECENT_CHUNKS) this.recent.shift();
    this.stream.acceptWaveform({ sampleRate: SAMPLE_RATE, samples: heard.chunk });
    this.streamSamples += heard.chunk.length;
    while (this.spotter.isReady(this.stream)) {
      this.spotter.decode(this.stream);
      this.decodes += 1;
      const { keyword, timestamps } = this.spotter.getResult(this.stream);
      if (keyword === "") continue;
      this.wake(timestamps.at(-1));
      return;
    }
  }

  /**
   * Where the wake word ended, in samples of the current stream. The spotter silently restarts
   * its clock at some decode after 1.5 s without speech, so its date is only right up to a whole
   * number of decodes; the last sound is the latest such moment the report allows.
   */
  private wakeWordEnd(lastSoundSeconds: number): number {
    const dated = Math.round((lastSoundSeconds * SAMPLE_RATE) / FRAME_SAMPLES);
    const latest = this.decodes * FRAMES_PER_DECODE - 1 - REPORT_DELAY_FRAMES;
    const missed = Math.floor((latest - dated) / FRAMES_PER_DECODE);
    const frame = dated + missed * FRAMES_PER_DECODE;
    return frame * FRAME_SAMPLES + (LAST_SOUND_MS / 1_000) * SAMPLE_RATE;
  }

  /** The wake word is reported late, so words already spoken after it are replayed. */
  private wake(lastSound: number | undefined): void {
    // Without a date, send only what follows from now on.
    const wordEnd = lastSound === undefined ? this.streamSamples : this.wakeWordEnd(lastSound);
    const after = Math.max(0, Math.floor((this.streamSamples - wordEnd) / CHUNK_SAMPLES));
    const replay = after === 0 ? [] : this.recent.slice(-after);
    this.restart();

    const state = { elapsedMs: 0, speechMs: 0, silenceMs: 0, spoke: false };
    this.listening = state;
    this.emit({ type: "wake" });
    for (const heard of replay) this.listen(state, heard);
  }

  private listen(state: Listening, { chunk, speech }: Heard): void {
    const ms = (chunk.length / SAMPLE_RATE) * 1_000;
    this.emit({ type: "audio", chunk });
    state.elapsedMs += ms;

    if (speech) {
      state.speechMs += ms;
      state.silenceMs = 0;
      state.spoke ||= state.speechMs >= SPEECH_START_MS;
    } else {
      state.silenceMs += ms;
      if (!state.spoke) state.speechMs = 0;
    }

    if (state.spoke && state.silenceMs >= REQUEST_PAUSE_MS) this.finish("pause");
    else if (!state.spoke && state.elapsedMs >= NO_SPEECH_MS) this.finish("nothing-said");
    else if (state.elapsedMs >= LONGEST_REQUEST_MS) this.finish("limit");
  }

  private finish(reason: EndReason): void {
    this.listening = null;
    this.emit({ type: "end", reason });
  }
}
