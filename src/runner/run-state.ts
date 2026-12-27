/** What one run shares between its windows, and what has to be put back when it ends. */
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

import type { RecordingMark } from "../helper/models.js";
import type { HelperProcess } from "../helper/process.js";

export type Recording = {
  id: number;
  window: number;
  started: number;
  out: string;
  marks: RecordingMark[];
};

export type RunState = {
  /** Texts typed so far, to tell old drafts from new text. */
  typed: string[];
  recording: Recording | null;
  /** Windows moved off the user's screen, by window ID. */
  aside: Map<number, { pid: number; session: string }>;
};

/** Refusals that mean the helper is not the one that moved the window. */
const HELPER_ENDED = new Set(["wrong_session", "not_running"]);

export function newRunState(): RunState {
  return { typed: [], recording: null, aside: new Map() };
}

export function recordingPath(now: Date): string {
  // The user looks for it by their own clock, not UTC.
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60_000);
  const stamp = local.toISOString().slice(0, 19).replaceAll(":", ".").replace("T", " at ");
  return join(homedir(), "Movies", `Jupiter ${stamp}.mp4`);
}

/** Writes the video and returns its path. */
export async function stopRecording(helper: HelperProcess, recording: Recording): Promise<string> {
  await helper.recordStop(recording.id, recording.out, recording.marks);
  return recording.out;
}

/**
 * What a stopped helper takes with it: it cancels its recordings and returns every window as it
 * exits. True when a recording was lost.
 */
export function forgetHelperState(run: RunState): boolean {
  const lost = run.recording !== null;
  run.recording = null;
  run.aside.clear();
  return lost;
}

/**
 * However the run ended: saves a recording the agent left running and returns the user's
 * windows. Sends no input to an app. Returns what the user should know, failures included: one
 * must not keep the next window off screen or replace the run's own result.
 */
export async function finishRun(helper: HelperProcess, run: RunState): Promise<string[]> {
  const notes: string[] = [];
  const { recording } = run;
  run.recording = null;
  if (recording) {
    try {
      notes.push(`Saved the recording to ${await stopRecording(helper, recording)}.`);
    } catch (error) {
      notes.push(`The recording could not be saved: ${messageOf(error)}.`);
    }
  }
  const aside = [...run.aside];
  run.aside.clear();
  for (const [window, { pid, session }] of aside) {
    try {
      const result = await helper.act({
        pid,
        window,
        session,
        nonce: randomUUID(),
        input: { op: "unlane", id: null },
      });
      if (result.kind === "sent") continue;
      // The helper that moved it has ended, and returned its windows as it did.
      if (result.kind === "rejected" && HELPER_ENDED.has(result.reason)) continue;
      notes.push(`A window may still be off screen: ${result.message}.`);
    } catch (error) {
      notes.push(`A window may still be off screen: ${messageOf(error)}.`);
    }
  }
  return notes;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
