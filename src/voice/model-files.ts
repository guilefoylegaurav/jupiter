/** The local wake-word and speech-detection models, pinned to the official downloads. */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Git-ignored; `npm run setup:voice` fills it. */
export const MODEL_DIR = fileURLToPath(new URL("../../voice-models/", import.meta.url));

export const MODEL_SHA256 = {
  "encoder.onnx": "0f35509ddeb9b39002fb077d979a9fe74f06eb0bc4dd5c34f512f82e5111d657",
  "decoder.onnx": "f7c331c5504c2e593c76ed22b728e3f554af6c4a383dde862e719ced08b1da19",
  "joiner.onnx": "bf7dff69e9f2cdbe9943d70da358f38b361c115ba0105bae7e908e0d6ec782f6",
  "tokens.txt": "450e56bd2f036fe5b6aa821865838cc5aa9d8b0106134ce9a9ba0664abe6cd10",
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
