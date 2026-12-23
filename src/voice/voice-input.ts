/** Microphone audio in, one spoken request at a time out. Owns the listener and its connection. */
import { Listener, type ListenerEvent } from "./listener.js";
import { modelsReady } from "./model-files.js";
import type { EndReason, SpokenRequest } from "./models.js";
import { Transcriber } from "./transcriber.js";

const VOCABULARY = ["Kestrel"];
const TRANSCRIPT_TIMEOUT_MS = 10_000;
/** After silence an empty transcript is expected, so there is little to wait for. */
const SILENCE_TIMEOUT_MS = 2_000;

type Handlers = {
  onWake: () => void;
  onTranscript: (text: string) => void;
  /** Empty text means nothing was said. */
  onRequest: (request: SpokenRequest) => void;
  onFailure: (message: string) => void;
};

type Turn = { transcriber: Transcriber; ended: EndReason | null };

export class VoiceInput {
  private listener: Listener | null = null;
  private turn: Turn | null = null;

  private constructor(
    private readonly apiKey: string,
    private readonly handlers: Handlers,
  ) {}

  static async open(apiKey: string, handlers: Handlers): Promise<VoiceInput> {
    if (!apiKey) {
      throw new Error("Voice needs GOOGLE_GENERATIVE_AI_API_KEY in .env. Add it, then restart.");
    }
    if (!(await modelsReady())) {
      throw new Error("Voice files are missing. Run “npm run setup:voice”, then try again.");
    }
    const voice = new VoiceInput(apiKey, handlers);
    try {
      voice.listener = await Listener.open((event) => {
        voice.handle(event);
      });
    } catch {
      throw new Error("The voice engine couldn’t start. Run “npm install”, then restart Kestrel.");
    }
    return voice;
  }

  /** While a finished request waits for its transcript, new speech is ignored. */
  push(chunk: Float32Array): void {
    if (!this.turn?.ended) this.listener?.push(chunk);
  }

  /** Drops the current request and everything heard; nothing more of it is sent or reported. */
  reset(): void {
    this.endTurn();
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
        this.reset();
        this.handlers.onRequest({ text, cutOff: turn.ended === "limit" });
      },
      (error: unknown) => {
        if (this.turn !== turn) return;
        this.reset();
        if (turn.ended === "nothing-said") this.handlers.onRequest({ text: "", cutOff: false });
        else this.handlers.onFailure(error instanceof Error ? error.message : "Voice failed.");
      },
    );
    this.handlers.onWake();
  }

  private endTurn(): void {
    this.turn?.transcriber.close();
    this.turn = null;
  }
}
