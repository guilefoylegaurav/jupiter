/** Runs on the audio thread: collects blocks into the chunk size main expects. */
import { CHUNK_SAMPLES } from "../voice/models.js";

// TypeScript's DOM library does not describe the audio thread's globals.
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void;

class Chunks extends AudioWorkletProcessor {
  private readonly chunk = new Float32Array(CHUNK_SAMPLES);
  private filled = 0;

  process([input]: Float32Array[][]): boolean {
    for (const sample of input?.[0] ?? []) {
      this.chunk[this.filled++] = sample;
      if (this.filled < CHUNK_SAMPLES) continue;
      this.port.postMessage(this.chunk);
      this.filled = 0;
    }
    return true;
  }
}

registerProcessor("chunks", Chunks);
