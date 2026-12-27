/** Microphone audio in, one spoken request at a time out. Owns the listener and its connection. */
import { Listener, type ListenerEvent } from "./listener.js";
import { modelsReady } from "./model-files.js";
import {
  CHUNK_SAMPLES,
  SAMPLE_RATE,
  type EndReason,
  type SpokenRequest,
  type Trigger,
} from "./models.js";
import { Transcriber } from "./transcriber.js";

const VOCABULARY = ["Jupiter"];
const TRANSCRIPT_TIMEOUT_MS = 10_000;
/** After silence an empty transcript is expected, so there is little to wait for. */
const SILENCE_TIMEOUT_MS = 2_000;
/** Audio kept while a transcript is awaited; no longer than that wait can last. */
const HELD_CHUNKS = Math.ceil(((TRANSCRIPT_TIMEOUT_MS / 1_000) * SAMPLE_RATE) / CHUNK_SAMPLES);

type Handlers = {
  /** A turn began: the wake word, or speech when the trigger was "speech". */
  onStart: () => void;
  onTranscript: (text: string) => void;
  /**
   * Empty text means no words were heard. `held` is what was said while the transcript was
   * awaited, so a quick "stop" after an instruction is not lost.
   */
  onRequest: (request: SpokenRequest, held: Float32Array[]) => void;
  onFailure: (message: string, held: Float32Array[]) => void;
};

type Turn = { transcriber: Transcriber; ended: EndReason | null };

export class VoiceInput {
  private listener: Listener | null = null;
  private turn: Turn | null = null;
  private held: Float32Array[] = [];

  private constructor(
    private readonly apiKey: string,
    private readonly handlers: Handlers,
  ) {}

  static async open(apiKey: string, handlers: Handlers): Promise<VoiceInput> {
    if (!apiKey) {
      throw new Error("Voice needs GOOGLE_GENERATIVE_AI_API_KEY in .env. Add it, then restart.");
    }
    if (!(await modelsReady())) {
      throw new Error("Voice files are missing. Run “npm run setup:voice”, then restart Jupiter.");
    }
    const voice = new VoiceInput(apiKey, handlers);
    try {
      voice.listener = await Listener.open((event) => {
        voice.handle(event);
      });
    } catch {
      throw new Error("The voice engine couldn’t start. Run “npm install”, then restart Jupiter.");
    }
    return voice;
  }

  /** While a finished turn waits for its transcript, new audio is held for the caller. */
  push(chunk: Float32Array, trigger: Trigger): void {
    if (!this.turn?.ended) {
      this.listener?.push(chunk, trigger);
      return;
    }
    this.held.push(chunk);
    if (this.held.length > HELD_CHUNKS) this.held.shift();
  }

  /** Speech has begun that may yet become a turn. */
  get speaking(): boolean {
    return this.listener?.speaking ?? false;
  }

  quietFor(ms: number): boolean {
    return this.listener?.quietFor(ms) ?? false;
  }

  /** Begins a turn without a trigger, for when Jupiter expects an answer right away. */
  listenNow(): void {
    if (!this.turn) this.listener?.listenNow();
  }

  /** Drops the current request and everything heard; nothing more of it is sent or reported. */
  reset(): void {
    this.endTurn();
    this.held = [];
    this.listener?.reset();
  }

  /** Releases the connection and lets go of the native objects. */
  close(): void {
    this.reset();
    this.listener = null;
  }

  private handle(event: ListenerEvent): void {
    switch (event.type) {
      case "wake":
        this.startTurn();
        return;
      case "audio":
        this.turn?.transcriber.audio(event.chunk);
        return;
      case "end":
        if (!this.turn) return;
        this.turn.ended = event.reason;
        // A one-word request can end before it counts as speech, so the transcript decides.
        this.turn.transcriber.finish(
          event.reason === "nothing-said" ? SILENCE_TIMEOUT_MS : TRANSCRIPT_TIMEOUT_MS,
        );
    }
  }

  private startTurn(): void {
    const transcriber = new Transcriber(this.apiKey, VOCABULARY, (text) => {
      if (this.turn === turn) this.handlers.onTranscript(text);
    });
    const turn: Turn = { transcriber, ended: null };
    this.turn = turn;
    transcriber.result.then(
      (text) => {
        if (this.turn !== turn) return;
        const held = this.held;
        this.reset();
        this.handlers.onRequest({ text, ended: turn.ended ?? "pause" }, held);
      },
      (error: unknown) => {
        if (this.turn !== turn) return;
        const held = this.held;
        this.reset();
        if (turn.ended === "nothing-said") {
          this.handlers.onRequest({ text: "", ended: "nothing-said" }, held);
        } else {
          this.handlers.onFailure(error instanceof Error ? error.message : "Voice failed.", held);
        }
      },
    );
    this.handlers.onStart();
  }

  private endTurn(): void {
    this.turn?.transcriber.close();
    this.turn = null;
  }
}
