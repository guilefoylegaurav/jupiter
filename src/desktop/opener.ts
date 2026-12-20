import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
/** Covers the bundle scan plus the opener's own 8 s wait for NSWorkspace. */
const OPEN_PROCESS_TIMEOUT_MS = 15_000;
const OPENER_BINARY = fileURLToPath(new URL("../open-app", import.meta.url));

export type OpenedApp = { name: string; bundleId: string; pid: number; wasRunning: boolean };

export type OpenResult =
  | { kind: "opened"; app: OpenedApp }
  | { kind: "ambiguous"; candidates: Array<{ name: string; bundleId: string }> }
  | { kind: "not_found" }
  /** macOS (or the opener) reported that nothing was opened. */
  | { kind: "failed"; reason: string }
  /** The request may have reached macOS: the opener timed out, was killed, or replied unreadably. */
  | { kind: "uncertain"; reason: string };

/** Asks the native opener to open an installed app by name. Stop rethrows the abort. */
export async function openApp(name: string, signal: AbortSignal): Promise<OpenResult> {
  signal.throwIfAborted();
  let stdout: string;
  try {
    ({ stdout } = await exec(OPENER_BINARY, [name, String(process.pid)], {
      signal,
      timeout: OPEN_PROCESS_TIMEOUT_MS,
      maxBuffer: 64 * 1024,
    }));
  } catch (error) {
    signal.throwIfAborted();
    // A string code (ENOENT, EACCES) is a spawn failure: the opener never ran.
    if (error instanceof Error && "code" in error && typeof error.code === "string") {
      return { kind: "failed", reason: `the app opener could not start (${error.code})` };
    }
    return { kind: "uncertain", reason: "the app opener timed out or exited abnormally" };
  }
  return parseReply(stdout);
}

function parseReply(stdout: string): OpenResult {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    return { kind: "uncertain", reason: "the app opener's reply was unreadable" };
  }
  if (typeof value !== "object" || value === null) {
    return { kind: "uncertain", reason: "the app opener's reply was invalid" };
  }
  if ("opened" in value) {
    const app = parseOpened(value.opened);
    return app ? { kind: "opened", app } : { kind: "uncertain", reason: "invalid opened reply" };
  }
  if ("ambiguous" in value && Array.isArray(value.ambiguous)) {
    const candidates = value.ambiguous.flatMap((item: unknown) => {
      const candidate = parseCandidate(item);
      return candidate ? [candidate] : [];
    });
    if (candidates.length > 0) return { kind: "ambiguous", candidates };
  }
  if ("error" in value) {
    if (value.error === "not_found") return { kind: "not_found" };
    if (value.error === "invalid") return { kind: "failed", reason: "the app name is invalid" };
    if (value.error === "launch_failed") {
      const detail =
        "message" in value && typeof value.message === "string" ? `: ${value.message}` : "";
      return { kind: "failed", reason: `macOS could not open it${detail}` };
    }
    if (value.error === "timeout") {
      return { kind: "uncertain", reason: "macOS did not confirm the open in time" };
    }
  }
  return { kind: "uncertain", reason: "the app opener's reply was invalid" };
}

function parseOpened(value: unknown): OpenedApp | null {
  if (
    typeof value !== "object" ||
    value === null ||
    !("name" in value) ||
    typeof value.name !== "string" ||
    value.name === "" ||
    !("bundleId" in value) ||
    typeof value.bundleId !== "string" ||
    value.bundleId === "" ||
    !("pid" in value) ||
    typeof value.pid !== "number" ||
    !Number.isSafeInteger(value.pid) ||
    value.pid <= 0 ||
    value.pid === process.pid ||
    !("wasRunning" in value) ||
    typeof value.wasRunning !== "boolean"
  ) {
    return null;
  }
  return {
    name: value.name,
    bundleId: value.bundleId,
    pid: value.pid,
    wasRunning: value.wasRunning,
  };
}

function parseCandidate(value: unknown): { name: string; bundleId: string } | null {
  if (
    typeof value !== "object" ||
    value === null ||
    !("name" in value) ||
    typeof value.name !== "string" ||
    !("bundleId" in value) ||
    typeof value.bundleId !== "string"
  ) {
    return null;
  }
  return { name: value.name, bundleId: value.bundleId };
}
