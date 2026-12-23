import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
/** Covers the native tool's own 1 s wait for the app to come forward. */
const RAISE_TIMEOUT_MS = 3_000;
const RAISE_BINARY = fileURLToPath(new URL("../raise-window", import.meta.url));

/**
 * Brings a window to the front so the user can see what Kestrel does there. False when macOS
 * did not do it: input is still guarded and works in the background, so a run can carry on.
 */
export async function raiseWindow(
  target: { pid: number; window: number },
  signal: AbortSignal,
): Promise<boolean> {
  signal.throwIfAborted();
  try {
    await exec(RAISE_BINARY, [String(target.pid), String(target.window)], {
      signal,
      timeout: RAISE_TIMEOUT_MS,
    });
    return true;
  } catch {
    signal.throwIfAborted();
    return false;
  }
}
