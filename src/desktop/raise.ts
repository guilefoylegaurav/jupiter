/** The native tool that brings a window forward and moves it in and out of full screen. */
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
/** Includes lookup, per-element 1 s AX waits and animation polling; normally 1 to 2 s. */
const RAISE_TIMEOUT_MS = 60_000;
const RAISE_BINARY = fileURLToPath(new URL("../raise-window", import.meta.url));

const FILLS = ["entered", "already", "unavailable", "failed", "too_slow", "not_asked"] as const;

type WindowId = { pid: number; window: number };

export type Raised =
  { front: true; fullScreen: (typeof FILLS)[number] } | { front: false; reason: string };

/**
 * Takes no abort signal: killed halfway, it could leave a window in full screen that nobody
 * knows to put back.
 */
export async function raiseWindow(target: WindowId, how: "front" | "fill"): Promise<Raised> {
  const reply = await ask(how, target);
  if (reply === null) return { front: false, reason: "no_answer" };
  if ("front" in reply && reply.front === true && "fullScreen" in reply) {
    const fullScreen = FILLS.find((fill) => fill === reply.fullScreen);
    if (fullScreen) return { front: true, fullScreen };
  }
  const reason = "reason" in reply && typeof reply.reason === "string" ? reply.reason : "invalid";
  return { front: false, reason };
}

/** A window or app that has closed counts as out of full screen. */
export async function leaveFullScreen(target: WindowId): Promise<boolean> {
  const reply = await ask("leave", target);
  if (reply === null) return false;
  if ("left" in reply) return reply.left === true;
  return "reason" in reply && (reply.reason === "window_closed" || reply.reason === "app_closed");
}

async function ask(command: string, { pid, window }: WindowId): Promise<object | null> {
  try {
    const { stdout } = await exec(RAISE_BINARY, [command, String(pid), String(window)], {
      timeout: RAISE_TIMEOUT_MS,
    });
    const reply: unknown = JSON.parse(stdout);
    return typeof reply === "object" && reply !== null && !Array.isArray(reply) ? reply : null;
  } catch (error) {
    console.warn("the window tool failed:", error instanceof Error ? error.message : "unknown");
    return null;
  }
}
