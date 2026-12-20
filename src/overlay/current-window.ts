import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { HelperError } from "../helper/models.js";
import type { UiTarget } from "../ui/models.js";

const exec = promisify(execFile);
const CAPTURE_TIMEOUT_MS = 5_000;
const CAPTURE_BINARY = fileURLToPath(new URL("../current-window", import.meta.url));

/** Capture before enabling overlay focus. This probe reads only the frontmost app's focused window. */
export async function currentWindow(signal: AbortSignal): Promise<UiTarget | null> {
  const { stdout } = await exec(CAPTURE_BINARY, [String(process.pid)], {
    signal,
    timeout: CAPTURE_TIMEOUT_MS,
    maxBuffer: 64 * 1024,
  });
  const value: unknown = JSON.parse(stdout);
  if (typeof value !== "object" || value === null) throw new Error("Invalid window capture reply.");
  if ("error" in value) {
    if (value.error === "permission") {
      throw new HelperError({
        source: "helper",
        kind: "permission",
        message: "macOS app-control permission is missing.",
      });
    }
    if (value.error === "unavailable") return null;
    throw new Error("Invalid window capture error.");
  }
  if (
    !("pid" in value) ||
    typeof value.pid !== "number" ||
    !Number.isSafeInteger(value.pid) ||
    value.pid <= 0 ||
    value.pid === process.pid ||
    !("window" in value) ||
    typeof value.window !== "number" ||
    !Number.isSafeInteger(value.window) ||
    value.window <= 0 ||
    !("app" in value) ||
    typeof value.app !== "string" ||
    value.app === "" ||
    !("title" in value) ||
    typeof value.title !== "string"
  ) {
    throw new Error("Invalid current-window identity.");
  }
  return {
    pid: value.pid,
    window: value.window,
    app: value.app,
    title: value.title,
  };
}
