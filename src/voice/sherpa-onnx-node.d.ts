/** The package ships no types; this covers only what Kestrel uses. */
declare module "sherpa-onnx-node" {
  export type Stream = {
    acceptWaveform(wave: { sampleRate: number; samples: Float32Array }): void;
  };

  export type KeywordSpotter = {
    createStream(): Stream;
    isReady(stream: Stream): boolean;
    decode(stream: Stream): void;
    getResult(stream: Stream): { keyword: string; timestamps: number[] };
  };

  export type Vad = {
    acceptWaveform(samples: Float32Array): void;
    isDetected(): boolean;
    isEmpty(): boolean;
    pop(): void;
    reset(): void;
  };

  const sherpa: {
    KeywordSpotter: new (config: object) => KeywordSpotter;
    Vad: new (config: object, bufferSeconds: number) => Vad;
  };
  export default sherpa;
}
