/** `npm run setup:voice`: downloads the voice models once and checks them. Safe to repeat. */
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { hasHash, MODEL_DIR, MODEL_SHA256, modelPath, modelsReady } from "./model-files.js";

const RELEASES = "https://github.com/k2-fsa/sherpa-onnx/releases/download";
/** NVIDIA Parakeet 110M, English, CC BY 4.0. */
const RECOGNIZER = "sherpa-onnx-nemo-parakeet_tdt_transducer_110m-en-36000-int8";
const RECOGNIZER_SHA256 = "f628312e9fdf8686374cb01a69425c41732529d540860311f16f37cbc32cfe9b";

/** Our file name -> its name inside the archive. */
const RECOGNIZER_FILES = {
  "encoder.onnx": `${RECOGNIZER}/encoder.int8.onnx`,
  "decoder.onnx": `${RECOGNIZER}/decoder.int8.onnx`,
  "joiner.onnx": `${RECOGNIZER}/joiner.int8.onnx`,
  "tokens.txt": `${RECOGNIZER}/tokens.txt`,
} as const;

async function download(url: string, path: string, sha256: string): Promise<void> {
  console.log(`Downloading ${url}`);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Download failed (HTTP ${String(response.status)}).`);
  await writeFile(path, Buffer.from(await response.arrayBuffer()));
  await verify(path, sha256);
}

async function verify(path: string, sha256: string): Promise<void> {
  if (!(await hasHash(path, sha256))) throw new Error(`Unexpected contents in ${path}.`);
}

/** Only checked files reach the model folder, each by one rename. */
async function install(from: string, name: keyof typeof MODEL_SHA256): Promise<void> {
  await verify(from, MODEL_SHA256[name]);
  const partial = `${modelPath(name)}.partial`;
  await copyFile(from, partial);
  await rename(partial, modelPath(name));
}

async function setup(): Promise<void> {
  if (await modelsReady()) {
    console.log(`Voice models are already in ${MODEL_DIR}`);
    return;
  }
  const work = await mkdtemp(join(tmpdir(), "jupiter-voice-"));
  try {
    const archive = join(work, "recognizer.tar.bz2");
    await download(`${RELEASES}/asr-models/${RECOGNIZER}.tar.bz2`, archive, RECOGNIZER_SHA256);
    const extracted = join(work, "extracted");
    await mkdir(extracted);
    await promisify(execFile)("/usr/bin/tar", [
      "-xjf",
      archive,
      "-C",
      extracted,
      ...Object.values(RECOGNIZER_FILES),
    ]);
    const detector = join(work, "silero_vad.onnx");
    await download(
      `${RELEASES}/asr-models/silero_vad.onnx`,
      detector,
      MODEL_SHA256["silero_vad.onnx"],
    );

    await mkdir(MODEL_DIR, { recursive: true });
    for (const name of ["encoder.onnx", "decoder.onnx", "joiner.onnx", "tokens.txt"] as const) {
      await install(join(extracted, RECOGNIZER_FILES[name]), name);
    }
    await install(detector, "silero_vad.onnx");
    console.log(`Voice models are ready in ${MODEL_DIR}`);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

setup().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Voice setup failed.");
  process.exitCode = 1;
});
