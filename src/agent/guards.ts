/**
 * Guards against loops (limits from Nanobrowser). A nudge is a note on the result that
 * caused it; a stop ends the run through one salvage call. Pure: returns new state.
 */

import type { ActionResult, ToolCall } from "./models.js";

const ERROR_STOP = 5;
const NO_EFFECT_NUDGE = 2;
const NO_EFFECT_STOP = 3;
const REPEAT_WINDOW = 6;
const REPEAT_LIMIT = 3;

export type Guards = {
  errorsInRow: number;
  /** Sent actions with no effect, per target. */
  noEffect: Record<string, number>;
  /** Signatures of the latest calls: tool, arguments, and what came of them. */
  recent: string[];
  /** Why the run must stop, once a limit is reached. */
  stop: string | null;
};

export function newGuards(): Guards {
  return { errorsInRow: 0, noEffect: {}, recent: [], stop: null };
}

export function recordGuards(
  guards: Guards,
  call: ToolCall,
  result: ActionResult,
): { guards: Guards; nudge: string | null } {
  const input = call.name === "select_window" ? withoutKeep(call.input) : call.input;
  const signature = `${call.name} ${JSON.stringify(input)} → ${outcomeOf(result)}`;
  const next: Guards = {
    errorsInRow: result.kind === "refused" ? guards.errorsInRow + 1 : 0,
    noEffect: { ...guards.noEffect },
    recent: [...guards.recent, signature].slice(-REPEAT_WINDOW),
    stop: guards.stop,
  };

  if (next.errorsInRow >= ERROR_STOP) {
    next.stop ??= `${String(ERROR_STOP)} calls in a row were refused or failed.`;
    return { guards: next, nudge: null };
  }

  if (result.kind === "sent" && result.effect === "none" && result.target !== null) {
    const count = (next.noEffect[result.target] ?? 0) + 1;
    next.noEffect[result.target] = count;
    if (count >= NO_EFFECT_STOP) {
      next.stop ??= `${call.name} on ${result.target} had no effect ${String(count)} times.`;
      return { guards: next, nudge: null };
    }
    if (count >= NO_EFFECT_NUDGE) {
      return {
        guards: next,
        nudge: `${call.name} on ${result.target} had no effect ${String(count)} times. Try another way, or call done.`,
      };
    }
  }

  const repeats = next.recent.filter((s) => s === signature).length;
  if (repeats >= REPEAT_LIMIT) {
    return {
      guards: next,
      nudge: `you made the same call with the same outcome ${String(repeats)} times in your last ${String(REPEAT_WINDOW)} calls. Try something else.`,
    };
  }
  return { guards: next, nudge: null };
}

/** Rewording select_window's note does not make the same selection new. */
function withoutKeep(input: unknown): unknown {
  if (typeof input !== "object" || input === null || !("keep" in input)) return input;
  const action: Record<string, unknown> = { ...input };
  delete action.keep;
  return action;
}

function outcomeOf(result: ActionResult): string {
  return result.kind === "sent" ? `${result.delivery} ${result.effect}` : result.kind;
}
