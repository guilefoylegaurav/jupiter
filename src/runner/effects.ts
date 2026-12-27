/** What each kind of input should visibly do, and what the model is told it did. Pure. */
import type { ActionResult } from "../agent/models.js";
import { wrapScreen } from "../agent/prompt.js";
import type { ActInput, ActResult, RecordingMark, WindowSnapshot } from "../helper/models.js";
import { openedBy } from "../observation/diff.js";
import { comparable, fieldText } from "../observation/field.js";
import { isTextEntry, webAncestor } from "../policy/context.js";
import type { InputAction } from "./action.js";
import { pictureRegion } from "./look.js";
import type { PageWait } from "./navigation.js";
import { contentMoved, type Outcome, type Settling, type TypedText } from "./outcome.js";
import { changesText, receipt, scrollText, targetKey } from "./report.js";

const SETTLE_MS = [100, 150, 250];
/** Chrome reports where a scroll ended about 0.5 s after its first movement (2026-12-23). */
const WEB_SCROLL_SETTLE_MS = [500, 300];
/** Their first visible change can be half-way. */
const SETTLING_OPS = new Set<ActInput["op"]>([
  "click_point",
  "right_click",
  "show",
  "click_at",
  "scroll_at",
  "drag",
  "timeline",
  "hover",
  "select",
]);
/** They place the caret, the keyboard or a selection inside a field, which often shows nothing. */
const CARET_OPS = new Set<ActInput["op"]>(["select_text", "take_focus"]);
const CLICKS = new Set<ActInput["op"]>(["press", "click", "click_point", "right_click"]);

/** How to tell that this input's visible effect has finished; see `observeOutcome`. */
export function settlingOf(input: ActInput, before: WindowSnapshot): Settling | null {
  const target = before.nodes.find((node) => node.id !== null && node.id === input.id);
  if (input.op === "scroll") {
    const web = target && (target.role === "web" || webAncestor(before, target) !== null);
    return {
      waitsMs: web ? WEB_SCROLL_SETTLE_MS : SETTLE_MS,
      done: (earlier, later) => !contentMoved(earlier, later, input),
    };
  }
  if (target?.role === "menuitem") {
    return {
      waitsMs: SETTLE_MS,
      done: (_, later) => !later.nodes.some((node) => node.id === target.id),
    };
  }
  return SETTLING_OPS.has(input.op) ? { waitsMs: SETTLE_MS, done: () => true } : null;
}

/** Clicking into a text field, or a navigation key in one; Return is not navigation. */
export function movesCaret(input: ActInput, before: WindowSnapshot): boolean {
  if (CARET_OPS.has(input.op)) return true;
  const target = before.nodes.find((node) => node.id === input.id);
  if (!target || !isTextEntry(target)) return false;
  if (input.op === "key") return input.combo !== "return";
  return input.op === "press" || input.op === "click" || input.op === "click_point";
}

/** The text this input puts into a field, if any. */
export function writtenText(input: ActInput): string | null {
  return input.op === "type" || input.op === "paste" || input.op === "set_value"
    ? input.text
    : null;
}

export function typedInto(input: ActInput): TypedText | null {
  const text = writtenText(input);
  return text !== null && input.id !== null ? { id: input.id, text } : null;
}

/** Where a click lands, for the cursor drawn into a recording. */
export function clickMark(
  input: ActInput,
  snapshot: WindowSnapshot,
  at_ms: number,
): RecordingMark | null {
  if (input.op === "click_at") return { at_ms, x: input.x, y: input.y, gesture: "click" };
  if (input.id === null || !CLICKS.has(input.op)) return null;
  const shown = pictureRegion(snapshot, input.id);
  return shown && { at_ms, x: shown.x + shown.w / 2, y: shown.y + shown.h / 2, gesture: "click" };
}

type Delivered = {
  action: InputAction;
  input: ActInput;
  result: Extract<ActResult, { kind: "sent" }>;
  before: WindowSnapshot;
  outcome: Outcome;
  caret: boolean;
  waitedForUser: boolean;
};

const PAGE_NOT_READY = {
  loading: "The page was still loading when Kestrel stopped waiting.",
  unsettled:
    "Kestrel could not confirm that the new page finished loading; it may still be on its way.",
} as const;

/**
 * The result of an input that was delivered and whose window could be read afterwards. A
 * page not known to have loaded leaves the effect unknown and not quiet, so the reply ends
 * there and the model looks again before acting on the page.
 */
export function describeEffect(delivery: Delivered & { page: PageWait["kind"] }): ActionResult {
  const described = describeDelivered(delivery);
  const { page } = delivery;
  if (described.kind !== "sent" || page === "none") return described;
  if (page === "loaded") {
    return { ...described, text: `${described.text}\nThe page finished loading.` };
  }
  const text = `${described.text}\n${PAGE_NOT_READY[page]} Use wait for something you expect on it before acting there; do not open the address or link again.`;
  return { ...described, text, effect: "unknown", quiet: false };
}

function describeDelivered(delivery: Delivered): ActionResult {
  const { action, input, result, before, outcome, caret, waitedForUser } = delivery;
  const { after, changes, moved } = outcome;
  const done = `${receipt(action)} (${result.performed}).`;
  const changed = changes.length > 0;
  const sent = {
    kind: "sent",
    target: targetKey(action),
    delivery: "delivered",
    effect: changed ? "changed" : "none",
    opened: openedBy(changes),
    waitedForUser,
  } as const;

  if (outcome.textShown === false && input.op === "paste") {
    const text = `${done} The field does not show the pasted text. Do not enter it again yet: read the window or see the field first. Only if the text is not there, type the same full text, line breaks included; do not shorten it. ${changesText(changes, after)}`;
    return { ...sent, text, effect: "unknown" };
  }
  if (outcome.textShown === false && !holdsReplacement(input, after)) {
    const text = `${done} The field does not show the typed text, so it may not have arrived. Do not type it again before checking with read. ${changesText(changes, after)}`;
    return { ...sent, text, effect: "unknown" };
  }
  if (outcome.textShown === null && writtenText(input) !== null && !changed) {
    const text = `${done} The window text cannot show whether it arrived. Do not type it again: use see to check.`;
    return { ...sent, text, effect: "unknown" };
  }
  if (moved !== null) {
    const what = moved ? "The content moved." : "Nothing moved: it may be at its end already.";
    const text = `${done} ${what} ${scrollText(changes, before, after)}`;
    return { ...sent, text, effect: moved || changed ? "changed" : "none" };
  }
  const what =
    input.op === "show" ? scrollText(changes, before, after) : changesText(changes, after);
  if (result.help !== null) {
    const text = `${done} Its help text:\n${wrapScreen(result.help)}\n${what}`;
    return { ...sent, text, quiet: true };
  }
  if (isAtPoint(input) && !changed) {
    const text = `${done} The window text did not change, but what is drawn there may have. Use see to check.`;
    return { ...sent, text, effect: "unknown" };
  }
  const quiet = caret && !changed;
  return { ...sent, text: `${done} ${what}${noteFor(input, changed, quiet)}`, quiet };
}

function noteFor(input: ActInput, changed: boolean, quiet: boolean): string {
  if (input.op === "select_text") {
    return " Typing or pasting into the same field now replaces this passage.";
  }
  if (quiet) return " That is normal: the caret is not visible here. Carry on.";
  if (changed) return "";
  if (input.op === "click_point" && input.count === 1) {
    return " Do not click it again: if you meant to open it, use double_click.";
  }
  if (input.op === "menu") return " Some commands, such as Copy, never show anything.";
  if (input.op === "hover") return " A tooltip that is only drawn shows in a picture from see.";
  return "";
}

function isAtPoint(input: ActInput): boolean {
  if (input.op === "hover") return input.id === null;
  return ["click_at", "scroll_at", "drag", "timeline"].includes(input.op);
}

/**
 * Replacing a field with what it already held changes nothing, yet the field is as asked. The
 * helper cuts long values, so then only the start can be compared.
 */
function holdsReplacement(input: ActInput, after: WindowSnapshot): boolean {
  if (input.op !== "set_value") return false;
  const field = after.nodes.find((node) => node.id === input.id && !node.dup);
  if (!field) return false;
  const { text, clipped } = fieldText(after, field);
  const [shown, wanted] = [comparable(text), comparable(input.text)];
  return clipped ? wanted.startsWith(shown) : wanted === shown;
}
