/** The local wake-word and speech-detection models, pinned to the official downloads. */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Git-ignored; `npm run setup:voice` fills it. */
export const MODEL_DIR = fileURLToPath(new URL("../../voice-models/", import.meta.url));

export const MODEL_SHA256 = {
  "encoder.onnx": "063fbc1aeae8a9b574607a331a00e60371846ef9eaa3c1d9ea48176665dfc693",
  "decoder.onnx": "f61ebd3eed3773a44d088d53dfae92dbb6aec4839f4dcaee2d402414741663a3",
  "joiner.onnx": "0d7a37e749d8055223029318d6ffae82db1dae2d315d0892a68ba5dad17c1d2d",
  "tokens.txt": "fd2ded4050a55d2b1578870ba8697d02371980217806b7558bd0a5cc60f3ba53",
  "silero_vad.onnx": "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6",
} as const;

export function modelPath(name: keyof typeof MODEL_SHA256): string {
  return join(MODEL_DIR, name);
}

/** False when a file is missing or damaged; the native library may crash on a damaged one. */
export async function modelsReady(): Promise<boolean> {
  const checks = await Promise.all(
    Object.entries(MODEL_SHA256).map(([name, sha256]) => hasHash(join(MODEL_DIR, name), sha256)),
  );
  return checks.every(Boolean);
}

export async function hasHash(path: string, sha256: string): Promise<boolean> {
  try {
    return (
      createHash("sha256")
        .update(await readFile(path))
        .digest("hex") === sha256
    );
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}
