/** The package ships no types; this covers only what Kestrel uses. */
declare module "sherpa-onnx-node" {
  export type Stream = {
    acceptWaveform(wave: { sampleRate: number; samples: Float32Array }): void;
  };

  export type OfflineRecognizer = {
    createStream(hotwords?: string): Stream;
    decode(stream: Stream): void;
    getResult(stream: Stream): { text: string; tokens: string[]; timestamps: number[] };
  };

  export type Vad = {
    acceptWaveform(samples: Float32Array): void;
    isDetected(): boolean;
    isEmpty(): boolean;
    pop(): void;
    reset(): void;
  };

  const sherpa: {
    OfflineRecognizer: { createAsync(config: object): Promise<OfflineRecognizer> };
    Vad: new (config: object, bufferSeconds: number) => Vad;
  };
  export default sherpa;
}
