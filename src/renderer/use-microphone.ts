import { useEffect, useRef, type RefObject } from "react";

import type { KestrelBridge } from "../ui/models.js";
import { SAMPLE_RATE } from "../voice/models.js";
import workletUrl from "./microphone-worklet.ts?worker&url";

/** Quiet speech should already move the wave; loud speech only just fills it. */
const LEVEL_GAIN = 2.5;

/**
 * Captures while main says the microphone is on, and really stops it otherwise.
 * Returns the current loudness, 0 to 1, for drawing only.
 */
export function useMicrophone(
  bridge: KestrelBridge,
  on: boolean,
  onFailed: () => void,
): RefObject<number> {
  const level = useRef(0);

  useEffect(() => {
    if (!on) return;
    const stop = new AbortController();
    const fail = (): void => {
      if (stop.signal.aborted) return;
      stop.abort();
      onFailed();
    };
    const hear = (chunk: Float32Array): void => {
      level.current = Math.min(1, Math.sqrt(loudness(chunk)) * LEVEL_GAIN);
      bridge.audio(chunk);
    };
    void capture(hear, fail, stop.signal).catch(fail);
    return () => {
      stop.abort();
      level.current = 0;
    };
  }, [bridge, on, onFailed]);

  return level;
}

async function capture(
  hear: (chunk: Float32Array) => void,
  lost: () => void,
  signal: AbortSignal,
): Promise<void> {
  const microphone = await navigator.mediaDevices.getUserMedia({
    // The wake word model was trained on plain recordings; this processing garbled what it heard.
    audio: {
      channelCount: 1,
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    },
  });
  const audio = new AudioContext({ sampleRate: SAMPLE_RATE });
  const release = (): void => {
    for (const track of microphone.getTracks()) track.stop();
    void audio.close();
  };
  // Turned off while macOS was still opening it.
  if (signal.aborted) {
    release();
    return;
  }
  signal.addEventListener("abort", release, { once: true });
  for (const track of microphone.getTracks()) track.addEventListener("ended", lost);

  await audio.audioWorklet.addModule(workletUrl);
  signal.throwIfAborted();
  const chunks = new AudioWorkletNode(audio, "chunks");
  chunks.port.onmessage = (event: MessageEvent<Float32Array>) => {
    if (!signal.aborted) hear(event.data);
  };
  audio.createMediaStreamSource(microphone).connect(chunks);
}

/** Root mean square. */
function loudness(chunk: Float32Array): number {
  return Math.sqrt(chunk.reduce((sum, sample) => sum + sample * sample, 0) / chunk.length);
}
