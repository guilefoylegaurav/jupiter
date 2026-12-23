/**
 * What a spoken reply means while a run is open. Words are matched whole, after dropping
 * punctuation and "please": "no, make it Saturday" is an instruction, not a refusal. Only
 * "allow" or "approve" approves: a "yes" or "okay" said nearby, or by a video, must not.
 */
import type { Answer, ApprovalChoice } from "../ui/models.js";

/** What a turn that needs no wake word is for. Fixed when the turn starts. */
export type RunTurn =
  /**
   * `resumeIfSilent` when the speech itself paused the run: silence carries on. `pause`
   * numbers each pause of the run, so a turn cannot outlive the pause it belongs to.
   */
  | { kind: "steer"; runId: string; pause: number; resumeIfSilent: boolean }
  | { kind: "answer"; runId: string; questionId: string; options: string[] }
  | { kind: "approval"; runId: string; approvalId: string; oneTimeOnly: boolean };

export type SpokenReply =
  | { kind: "stop" }
  /** Null carries on with the same task. */
  | { kind: "steer"; text: string | null }
  | { kind: "answer"; answer: Answer }
  | { kind: "approve"; choice: ApprovalChoice }
  /** Nothing usable was said; keep waiting and listen again, with this hint if any. */
  | { kind: "again"; hint: string | null };

/** What the turn heard: `silent` only when no speech was detected at all. */
export type Said = { text: string; silent: boolean };

const STOP = ["stop", "stop it", "stop now", "stop the run", "stop stop"];
const RESUME = ["resume", "continue", "carry on", "go on", "keep going"];
const SKIP = ["skip", "skip it", "skip this", "you choose", "you decide"];
const ALLOW = [
  "allow",
  "allow it",
  "allow once",
  "yes allow",
  "yes allow it",
  "approve",
  "approve it",
];
/** Too common in passing to approve, too clear to treat as an instruction. */
const ACKNOWLEDGE = ["yes", "yeah", "yep", "ok", "okay", "sure", "go ahead", "do it"];
const NO = ["no", "nope", "deny", "deny it", "dont", "do not", "dont do it", "no thanks"];
const WHOLE_APP = ["allow for this run", "allow this app", "allow all", "allow everything"];

const APPROVAL_HINT = "Say “allow” or “deny”, or what to change.";

export const UNHEARD = "Didn’t catch that. Say it again.";

export function replyTo(turn: RunTurn, { text, silent }: Said): SpokenReply {
  const said = normalize(text);
  if (said === "") {
    // Speech without words may have been a "stop" the transcript missed: never resume on it.
    if (!silent) return { kind: "again", hint: UNHEARD };
    if (turn.kind === "steer" && turn.resumeIfSilent) return { kind: "steer", text: null };
    return { kind: "again", hint: null };
  }
  if (STOP.includes(said)) return { kind: "stop" };
  switch (turn.kind) {
    case "steer":
      return { kind: "steer", text: RESUME.includes(said) ? null : text.trim() };
    case "answer": {
      if (SKIP.includes(said)) return { kind: "answer", answer: { kind: "skipped" } };
      const option = turn.options.find((candidate) => normalize(candidate) === said);
      return { kind: "answer", answer: { kind: "answered", text: option ?? text.trim() } };
    }
    case "approval":
      if (ALLOW.includes(said)) return { kind: "approve", choice: "yes" };
      if (NO.includes(said)) return { kind: "approve", choice: "no" };
      if (ACKNOWLEDGE.includes(said)) {
        return { kind: "again", hint: "Say “allow” to allow this step, or “deny”." };
      }
      if (WHOLE_APP.includes(said)) {
        return turn.oneTimeOnly
          ? { kind: "again", hint: `This step can only be allowed once. ${APPROVAL_HINT}` }
          : { kind: "approve", choice: "app" };
      }
      // Anything else changes the plan, like "Change something": the step is not taken.
      return { kind: "steer", text: text.trim() };
  }
}

/** Checked on its own, so a "stop" after an earlier instruction still ends the run. */
export function isStop(text: string): boolean {
  return STOP.includes(normalize(text));
}

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[’']/g, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter((word) => word !== "" && word !== "please")
    .join(" ");
}
