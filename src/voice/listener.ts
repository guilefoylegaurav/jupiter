/** Decides, on this Mac, which audio is a request. Nothing here saves or sends sound. */
import type { Vad } from "sherpa-onnx-node";

import { modelPath } from "./model-files.js";
import { CHUNK_SAMPLES, SAMPLE_RATE, type EndReason, type Trigger } from "./models.js";
import { WakeWord } from "./wake-word.js";

const SPEECH_START_MS = 200;
/** Silence that ends a request; shorter feels quicker but cuts off a user who pauses to think. */
const REQUEST_PAUSE_MS = 1_000;
const NO_SPEECH_MS = 6_000;
const LONGEST_REQUEST_MS = 60_000;

/** Kept from before speech is noticed, so its first sound is not lost. */
const RECENT_MS = 600;
const RECENT_CHUNKS = Math.ceil(((RECENT_MS / 1_000) * SAMPLE_RATE) / CHUNK_SAMPLES);

/** At rest only the opening of each stretch of speech is transcribed, a few times as it grows. */
const OPENING_MS = 3_000;
const CHECK_EVERY_MS = 250;
/** Quiet this long separates two stretches of speech. */
const STRETCH_GAP_MS = 300;

export type ListenerEvent =
  { type: "wake" } | { type: "audio"; chunk: Float32Array } | { type: "end"; reason: EndReason };

type Listening = { elapsedMs: number; speechMs: number; silenceMs: number; spoke: boolean };
/** Speech at rest that may start with the wake word; `opening` is null once ruled out. */
type Stretch = { opening: Heard[] | null; uncheckedMs: number };
type Heard = { chunk: Float32Array; speech: boolean };

export class Listener {
  /** The last moments at rest, kept only in memory. */
  private recent: Heard[] = [];
  private stretch: Stretch | null = null;
  private listening: Listening | null = null;
  private trigger: Trigger = "wake-word";
  /** Continuous speech so far while waiting with the "speech" trigger. */
  private onsetMs = 0;
  /** Continuous quiet so far while waiting, whatever the trigger. */
  private quietMs = 0;

  private constructor(
    private readonly wakeWord: WakeWord,
    private readonly vad: Vad,
    private readonly emit: (event: ListenerEvent) => void,
  ) {}

  /** Loads the native library only here, so a broken install cannot stop typed commands. */
  static async open(emit: (event: ListenerEvent) => void): Promise<Listener> {
    const { default: sherpa } = await import("sherpa-onnx-node");
    const wakeWord = await WakeWord.open();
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
    return new Listener(wakeWord, vad, emit);
  }

  /** Time is counted in samples, so a slow computer cannot shorten the user's pause. */
  push(chunk: Float32Array, trigger: Trigger): void {
    this.vad.acceptWaveform(chunk);
    // Only the live yes/no is used; finished segments would otherwise pile up.
    while (!this.vad.isEmpty()) this.vad.pop();

    const heard = { chunk, speech: this.vad.isDetected() };
    if (this.listening) {
      this.listen(this.listening, heard);
      return;
    }
    // What was heard for the other trigger must not count towards this one.
    if (trigger !== this.trigger) {
      this.trigger = trigger;
      this.restart();
    }
    this.quietMs = heard.speech ? 0 : this.quietMs + chunkMs(chunk);
    if (trigger === "speech") this.awaitSpeech(heard);
    else if (trigger === "wake-word") this.rest(heard);
  }

  /** Whether it has been quiet this long since the last reset or speech. */
  quietFor(ms: number): boolean {
    return !this.listening && this.quietMs >= ms;
  }

  /** Speech has begun but is not yet long enough to start a turn. */
  get speaking(): boolean {
    return this.onsetMs > 0;
  }

  /**
   * Starts a turn now, without waiting for a trigger; silence then ends it as nothing said.
   * Speech already begun is replayed into it, so a starting word is not lost.
   */
  listenNow(): void {
    if (this.listening) return;
    const replay = this.onsetMs > 0 ? this.recent : [];
    this.restart();
    this.begin(replay);
  }

  /** Forgets everything heard so far and waits for the wake word again. */
  reset(): void {
    this.listening = null;
    this.vad.reset();
    this.restart();
  }

  private restart(): void {
    this.recent = [];
    this.onsetMs = 0;
    this.quietMs = 0;
    this.stretch = null;
  }

  private remember(heard: Heard): void {
    this.recent.push(heard);
    if (this.recent.length > RECENT_CHUNKS) this.recent.shift();
  }

  /** The onset is replayed, so a word as short as "stop" is heard whole. */
  private awaitSpeech(heard: Heard): void {
    this.remember(heard);
    this.onsetMs = heard.speech ? this.onsetMs + chunkMs(heard.chunk) : 0;
    if (this.onsetMs < SPEECH_START_MS) return;
    const replay = this.recent;
    this.restart();
    this.begin(replay);
  }

  private rest(heard: Heard): void {
    if (!this.stretch) {
      this.remember(heard);
      if (!heard.speech) return;
      this.stretch = { opening: this.recent, uncheckedMs: 0 };
      this.recent = [];
      return;
    }
    const { stretch } = this;
    const over = this.quietMs >= STRETCH_GAP_MS;
    if (stretch.opening) {
      stretch.opening.push(heard);
      stretch.uncheckedMs += chunkMs(heard.chunk);
      const full = stretch.opening.length * chunkMs(heard.chunk) >= OPENING_MS;
      if (over || full || stretch.uncheckedMs >= CHECK_EVERY_MS) {
        stretch.uncheckedMs = 0;
        if (this.wokeIn(stretch.opening)) return;
      }
      if (full) stretch.opening = null;
    }
    if (over) this.stretch = null;
  }

  /** Words already spoken after the wake word are replayed; the wake word itself is not. */
  private wokeIn(opening: Heard[]): boolean {
    const end = this.wakeWord.endIn(opening.map(({ chunk }) => chunk));
    // Recognised before its last sound was heard: the next check places the end properly.
    if (end === null || end > opening.length * CHUNK_SAMPLES) return false;
    this.restart();
    this.begin(opening.slice(Math.ceil(end / CHUNK_SAMPLES)));
    return true;
  }

  private begin(replay: Heard[]): void {
    const state = { elapsedMs: 0, speechMs: 0, silenceMs: 0, spoke: false };
    this.listening = state;
    this.emit({ type: "wake" });
    for (const heard of replay) this.listen(state, heard);
  }

  private listen(state: Listening, { chunk, speech }: Heard): void {
    const ms = chunkMs(chunk);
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
    // Not while a sound is starting: it may be the first word.
    // Continuous quiet, so a short sound near the deadline cannot pass for silence.
    else if (!state.spoke && state.silenceMs >= NO_SPEECH_MS) this.finish("nothing-said");
    else if (state.elapsedMs >= LONGEST_REQUEST_MS) this.finish("limit");
  }

  private finish(reason: EndReason): void {
    this.listening = null;
    this.emit({ type: "end", reason });
  }
}

function chunkMs(chunk: Float32Array): number {
  return (chunk.length / SAMPLE_RATE) * 1_000;
}
