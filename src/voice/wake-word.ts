/** Finds "Hey Jupiter" at the start of speech by transcribing it on this Mac. */
import type { OfflineRecognizer } from "sherpa-onnx-node";

import { modelPath } from "./model-files.js";
import { SAMPLE_RATE } from "./models.js";

/** The phrase in the model's own word pieces. The boost only makes it likelier among guesses. */
const EXPECTED = "▁He y ▁J u p ite r :2.0";
const WAKE_WORD = /^\W*hey\W+jupiter\b/i;
/** From the start of the last sound ("-er") to its end. */
const LAST_SOUND_SAMPLES = 0.2 * SAMPLE_RATE;
/** The model hears the first word better after a moment of quiet. */
const PADDING_SAMPLES = 0.3 * SAMPLE_RATE;

export class WakeWord {
  private constructor(private readonly recognizer: OfflineRecognizer) {}

  /** Loads the native library only here, so a broken install cannot stop typed commands. */
  static async open(): Promise<WakeWord> {
    const { default: sherpa } = await import("sherpa-onnx-node");
    const recognizer = await sherpa.OfflineRecognizer.createAsync({
      featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
      modelConfig: {
        transducer: {
          encoder: modelPath("encoder.onnx"),
          decoder: modelPath("decoder.onnx"),
          joiner: modelPath("joiner.onnx"),
        },
        modelType: "nemo_transducer",
        tokens: modelPath("tokens.txt"),
        numThreads: 2,
        provider: "cpu",
      },
      // The expected phrase works only with this search.
      decodingMethod: "modified_beam_search",
      maxActivePaths: 4,
    });
    return new WakeWord(recognizer);
  }

  /** Where the wake word ends, in samples; null when the speech does not start with it. */
  endIn(speech: Float32Array[]): number | null {
    const length = speech.reduce((sum, chunk) => sum + chunk.length, 0);
    const samples = new Float32Array(length + 2 * PADDING_SAMPLES);
    let at = PADDING_SAMPLES;
    for (const chunk of speech) {
      samples.set(chunk, at);
      at += chunk.length;
    }
    const stream = this.recognizer.createStream(EXPECTED);
    stream.acceptWaveform({ sampleRate: SAMPLE_RATE, samples });
    this.recognizer.decode(stream);
    const { tokens, timestamps } = this.recognizer.getResult(stream);

    let text = "";
    for (const [index, token] of tokens.entries()) {
      text += token.replaceAll("▁", " ");
      const seconds = timestamps[index];
      if (seconds === undefined || !WAKE_WORD.test(text)) continue;
      return Math.round(seconds * SAMPLE_RATE) - PADDING_SAMPLES + LAST_SOUND_SAMPLES;
    }
    return null;
  }
}
