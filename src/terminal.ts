/** The terminal stands in for the UI: approval questions and run progress. No Electron here. */

import { createInterface } from "node:readline/promises";

import type { ActionResult, LoopEvent, TaskEnd } from "./agent/models.js";
import type {
  Approval,
  ApprovalControl,
  ApprovalRequest,
  ApprovalStep,
  AskUser,
} from "./runner/models.js";

/**
 * Asks on stdin. While a question is open the terminal is in raw mode, so Ctrl-C reaches
 * readline rather than the process: `onInterrupt` is the same Stop as the process handler.
 * An empty answer is no.
 */
export function terminalAsker(onInterrupt: () => void): AskUser {
  return async (request, signal): Promise<Approval> => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.on("SIGINT", onInterrupt);
    try {
      for (;;) {
        const choices = request.oneTimeOnly
          ? ""
          : " / [a]llow detected changes in this app for this run";
        const prompt = `  ? ${question(request)} [y]es / [n]o${choices}: `;
        const answer = (await rl.question(prompt, { signal })).trim().toLowerCase();
        if (answer === "y" || answer === "yes") return "yes";
        if (answer === "a" && !request.oneTimeOnly) return "app";
        if (answer === "n" || answer === "no" || answer === "") return "no";
      }
    } finally {
      rl.close();
    }
  };
}

function question(request: ApprovalRequest): string {
  const { step } = request;
  const literal = stepLines(step)
    .map((line) => `\n    ${quote(line)}`)
    .join("");
  const where = request.where.length > 0 ? `\n  Near: ${request.where.map(quote).join(", ")}` : "";
  const label = step.kind === "replace" ? "In the field now, will be lost" : "Text";
  const contents = request.contents
    .map(({ text, clipped, typedThisRun }) => {
      const origin = typedThisRun ? "" : " (not all typed by Jupiter in this run)";
      return `\n  ${label}: ${quote(text)}${clipped ? "… (only the start is shown)" : ""}${origin}`;
    })
    .join("");
  const hidden =
    step.kind === "replace" && contents === "" ? `\n  ${label}: Jupiter can’t show it here` : "";
  const once = request.oneTimeOnly ? "\n  One-time approval only." : "";
  return `${stepText(step)} in ${quote(request.app)} — ${quote(request.window)}?${literal}\n  ${request.reason}${contents}${hidden}${where}${once}\n `;
}

/** The lines of a script or timeline, all of which the user is approving. */
function stepLines(step: ApprovalStep): string[] {
  if (step.kind === "script") return step.source.split("\n");
  return step.kind === "timeline" ? step.events : [];
}

function stepText(step: ApprovalStep): string {
  switch (step.kind) {
    case "click":
      return `Click ${controlText(step.control)}`;
    case "double_click":
      return `Double-click ${controlText(step.control)}`;
    case "right_click":
      return `Right-click ${controlText(step.control)}`;
    case "select":
      return `Select ${controlText(step.control)}`;
    case "replace": {
      const text = step.text === "" ? "nothing, leaving it empty," : quote(step.text);
      return `Replace all text in ${controlText(step.control)} with ${text}`;
    }
    case "drag":
      return `Drag from ${controlText(step.from)} to ${controlText(step.to)}`;
    case "timeline":
      return `Play the ${String(step.events.length)} key and pointer event(s) below`;
    case "script":
      return `Run the ${quote(step.language)} script below while working`;
    case "record":
      return "Record a video of this window";
    case "menu":
      return `Choose menu ${step.path.map(quote).join(" > ")}`;
    case "type":
      return `Type ${quote(step.text)}${step.control ? ` into ${controlText(step.control)}` : ""}`;
    case "key": {
      const times = step.repeat > 1 ? ` ×${String(step.repeat)}` : "";
      return `Press ${quote(step.key)}${times}${step.control ? ` on ${controlText(step.control)}` : ""}`;
    }
  }
}

function controlText({ role, label }: ApprovalControl): string {
  return label === null ? role : `${role} ${quote(label)}`;
}

/** Escape terminal controls and invisible direction overrides, without altering delivered text. */
function quote(value: string): string {
  return JSON.stringify(value).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (char) => {
    const code = char.codePointAt(0);
    if (code === undefined) throw new Error("Expected an approval-display character.");
    return `\\u{${code.toString(16)}}`;
  });
}

export function printEvent(event: LoopEvent): void {
  if (event.type === "first_call") console.log(`  first call after ${ms(event.ms)}`);
  else if (event.type === "reply")
    console.log(`  reply ${String(event.turn)} took ${ms(event.ms)}`);
  else if (event.type === "usage") {
    const { inputTokens, cachedTokens, outputTokens } = event.usage;
    console.log(
      `  tokens: in ${String(inputTokens ?? "?")} (cached ${String(cachedTokens ?? "?")}), out ${String(outputTokens ?? "?")}`,
    );
  } else if (event.type === "action") {
    console.log(
      `  ${event.call.name} ${JSON.stringify(event.call.input)} → ${outcome(event.result)}`,
    );
  }
}

/** What the model was told about an action, window text included; opt-in for that reason. */
export function printResultText(event: LoopEvent): void {
  if (event.type !== "action") return;
  console.log(`    ${event.result.text.replaceAll("\n", "\n    ")}`);
}

export function printEnd(end: TaskEnd, totalMs: number): void {
  const turns = `${String(end.turns)} turn(s), ${ms(totalMs)}`;
  if (end.status === "done") {
    const reason = end.reason === undefined ? "" : ` (${end.reason})`;
    console.log(`\n${end.outcome}${reason}: ${end.summary}\n${turns}`);
  } else if (end.status === "failed") console.log(`\nfailed: ${end.reason}\n${turns}`);
  else console.log(`\nstopped\n${turns}`);
}

/** One line per action; refusals show their reason, never window text. */
function outcome(result: ActionResult): string {
  if (result.kind === "refused") return result.text.split("\n", 1)[0] ?? "refused";
  if (result.kind === "paused") return "not sent: paused";
  if (result.kind === "observed") return "read the window";
  if (result.kind === "context") return result.text.split(/\.( |\n|$)/, 1)[0] ?? "desktop context";
  const opened = result.opened === null ? "" : `, opened ${result.opened}`;
  return `${result.delivery}, effect ${result.effect}${opened}`;
}

function ms(value: number): string {
  return `${String(Math.round(value))} ms`;
}
