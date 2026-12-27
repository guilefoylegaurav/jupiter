/** The native tool that brings a window to the front, switching to the desktop that holds it. */
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
/** Includes lookup, per-element 1 s AX waits and animation polling; normally 1 to 2 s. */
const RAISE_TIMEOUT_MS = 60_000;
/** The check reads window-server metadata only; it normally answers in tens of milliseconds. */
const CHECK_TIMEOUT_MS = 3_000;
const RAISE_BINARY = fileURLToPath(new URL("../raise-window", import.meta.url));

type WindowId = { pid: number; window: number };

export type Raised = { front: true } | { front: false; reason: string };

/** Leaves the window's size and full-screen state as they are. */
export async function raiseWindow(target: WindowId): Promise<Raised> {
  return raisedFrom(await ask("front", target, RAISE_TIMEOUT_MS));
}

/**
 * Whether the window is in front on the desktop showing now, without raising it. Any doubt,
 * including no answer, reads as not in front.
 */
export async function windowInFront(target: WindowId): Promise<Raised> {
  return raisedFrom(await ask("check", target, CHECK_TIMEOUT_MS));
}

function raisedFrom(reply: object | null): Raised {
  if (reply === null) return { front: false, reason: "no_answer" };
  if ("front" in reply && reply.front === true) return { front: true };
  const reason = "reason" in reply && typeof reply.reason === "string" ? reply.reason : "invalid";
  return { front: false, reason };
}

async function ask(
  command: string,
  { pid, window }: WindowId,
  timeout: number,
): Promise<object | null> {
  try {
    const { stdout } = await exec(RAISE_BINARY, [command, String(pid), String(window)], {
      timeout,
    });
    const reply: unknown = JSON.parse(stdout);
    return typeof reply === "object" && reply !== null && !Array.isArray(reply) ? reply : null;
  } catch (error) {
    console.warn("the window tool failed:", error instanceof Error ? error.message : "unknown");
    return null;
  }
}
