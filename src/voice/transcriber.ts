/** One Gemini Transcribe Live turn: opened on the wake word, closed after the transcript. */
import { SAMPLE_RATE } from "./models.js";

const MODEL = "models/gemini-transcribe-live-1";
const URL_BASE =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
/** Gemini asks for roughly 100 ms per message: 3 chunks of 32 ms. */
const CHUNKS_PER_MESSAGE = 3;

type Reply = { ready: boolean; interim: string; final: string; done: boolean };

export class Transcriber {
  /** Settles once: the final text, or a failure that is safe to show. */
  readonly result: Promise<string>;
  private readonly socket: WebSocket;
  private waiting: string[] = [];
  private chunks: Float32Array[] = [];
  private ready = false;
  private finishing = false;
  private text = "";
  private timer: NodeJS.Timeout | undefined;
  private resolve: (text: string) => void = () => undefined;
  private reject: (error: Error) => void = () => undefined;

  constructor(
    key: string,
    vocabulary: string[],
    private readonly onText: (text: string) => void,
  ) {
    this.result = new Promise<string>((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
    this.socket = new WebSocket(`${URL_BASE}?key=${encodeURIComponent(key)}`);
    this.socket.binaryType = "arraybuffer";
    this.socket.onopen = () => {
      this.socket.send(
        JSON.stringify({
          setup: {
            model: MODEL,
            generationConfig: { responseModalities: ["TEXT"] },
            // The Mac decides when the user has finished, not the server.
            realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
            // Naming languages made transcripts worse, so Gemini detects them.
            inputAudioTranscription: { languageCodes: [], customVocabulary: vocabulary },
          },
        }),
      );
    };
    this.socket.onmessage = (event) => {
      try {
        this.receive(parseReply(event.data));
      } catch {
        this.reject(new Error("The transcription service sent an unreadable reply."));
      }
    };
    // The error event can carry the URL, and so the key; report neither.
    this.socket.onerror = () => {
      this.reject(new Error("Couldn’t reach the transcription service."));
    };
    this.socket.onclose = (event) => {
      this.reject(
        new Error(
          `Transcription stopped (code ${String(event.code)}). Check the connection and API key.`,
        ),
      );
    };
    this.send({ activityStart: {} });
  }

  audio(chunk: Float32Array): void {
    this.chunks.push(chunk);
    if (this.chunks.length >= CHUNKS_PER_MESSAGE) this.flush();
  }

  /** No more audio follows; `result` settles within the timeout. */
  finish(timeoutMs: number): void {
    this.flush();
    this.finishing = true;
    this.send({ activityEnd: {} });
    this.timer = setTimeout(() => {
      this.reject(new Error("The transcript didn’t arrive in time."));
    }, timeoutMs);
  }

  close(): void {
    clearTimeout(this.timer);
    this.waiting = [];
    this.socket.close();
  }

  private receive(reply: Reply): void {
    if (reply.ready) {
      this.ready = true;
      for (const message of this.waiting.splice(0)) this.socket.send(message);
    }
    this.text += reply.final;
    if (reply.interim || reply.final) this.onText((this.text + reply.interim).trim());
    if (reply.done && this.finishing) this.resolve(this.text.trim());
  }

  private flush(): void {
    if (this.chunks.length === 0) return;
    const data = Buffer.concat(this.chunks.map(pcm16)).toString("base64");
    this.chunks = [];
    this.send({ audio: { data, mimeType: `audio/pcm;rate=${String(SAMPLE_RATE)}` } });
  }

  /** Until setup completes, messages wait here in order, so the first words survive. */
  private send(realtimeInput: object): void {
    const message = JSON.stringify({ realtimeInput });
    if (this.ready) this.socket.send(message);
    else this.waiting.push(message);
  }
}

function pcm16(samples: Float32Array): Buffer {
  const bytes = Buffer.alloc(samples.length * 2);
  samples.forEach((sample, i) => {
    bytes.writeInt16LE(Math.round(Math.max(-1, Math.min(1, sample)) * 32_767), i * 2);
  });
  return bytes;
}

function parseReply(data: unknown): Reply {
  const json: unknown = JSON.parse(
    data instanceof ArrayBuffer ? Buffer.from(data).toString("utf8") : String(data),
  );
  const content = field(json, "serverContent");
  return {
    ready: field(json, "setupComplete") !== undefined,
    interim: textOf(field(content, "interimInputTranscription")),
    final: textOf(field(content, "inputTranscription")),
    done: field(content, "turnComplete") === true || field(content, "generationComplete") === true,
  };
}

function field(value: unknown, name: string): unknown {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)[name]
    : undefined;
}

function textOf(value: unknown): string {
  const text = field(value, "text");
  return typeof text === "string" ? text : "";
}
