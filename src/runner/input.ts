/** Bind model actions to observed destinations before assessment and helper delivery. */
import type { Parsed } from "../agent/tools.js";
import type { ActInput, Expect, SnapshotNode, WindowSnapshot } from "../helper/models.js";
import { isTextEntry } from "../policy/context.js";
import type { Action } from "./action.js";

const NAVIGATION = new Set([
  "tab",
  "shift+tab",
  "left",
  "right",
  "up",
  "down",
  "home",
  "end",
  "pageup",
  "pagedown",
]);
const ACTIVATABLE = new Set(["button", "link", "menuitem", "checkbox", "radio", "tab"]);
const SUBMISSION = new Set(["enter", "return"]);
/** Hush's key parser names this key `enter` or `return`; send one spelling. */
const SUBMISSION_COMBO = "return";

export function prepareInput(
  action: Exclude<Action, { tool: "read" }>,
  evidence: { planned: WindowSnapshot; latest: WindowSnapshot; current: WindowSnapshot },
): Parsed<ActInput> {
  const implicit = action.tool === "key" || action.id === null;
  const reference = implicit ? evidence.latest : evidence.planned;
  if (
    reference.session !== evidence.current.session ||
    reference.pid !== evidence.current.pid ||
    reference.window !== evidence.current.window
  ) {
    return fail("The helper session or window changed. Read and replan.");
  }
  const original = implicit
    ? focused(evidence.latest)
    : evidence.planned.nodes.find((node) => node.id === action.id && !node.dup);
  if (!original?.id || original.ctx === null) {
    return fail("The action has no uniquely identified, guardable destination. Read again.");
  }
  const current = evidence.current.nodes.find((node) => node.id === original.id && !node.dup);
  if (!current || !sameTarget(original, current)) {
    return fail("The destination changed or left the window. Read and replan.");
  }
  if (current.states.includes("disabled") || current.states.includes("hidden")) {
    return fail("The destination is disabled or hidden.");
  }
  if (implicit && focused(evidence.current)?.id !== original.id) {
    return fail("Keyboard focus changed. Read and replan.");
  }
  const expect: Expect = { role: original.role, name: original.name ?? "", ctx: original.ctx };
  if (action.tool === "type") {
    // Never send handle-free typing: the helper targets and validates this exact field.
    return { ok: true, value: { op: "type", text: action.text, id: original.id, expect } };
  }
  if (action.tool === "click") {
    return { ok: true, value: { op: clickOp(original), id: original.id, expect } };
  }

  const combo = action.combo.trim().toLowerCase();
  if (["enter", "return", "space"].includes(combo) && ACTIVATABLE.has(current.role)) {
    if (action.repeat !== 1) return fail("Repeated activation needs separate observed actions.");
    // A guarded activation, not a key sent to whichever field gains focus.
    return { ok: true, value: { op: clickOp(original), id: original.id, expect } };
  }
  if (SUBMISSION.has(combo) && isTextEntry(current)) {
    if (action.repeat !== 1) return fail("Repeated Return needs separate observed actions.");
    // Same guards as navigation: the field was focused in the latest read and still is.
    return {
      ok: true,
      value: { op: "key", combo: SUBMISSION_COMBO, repeat: 1, id: original.id, expect },
    };
  }
  if (!NAVIGATION.has(combo)) {
    return fail(
      "The helper cannot bind this key or shortcut to its focused destination; Return is supported only in a focused text field. Click the actual control instead, or let the user perform the key.",
    );
  }
  return {
    ok: true,
    value: { op: "key", combo, repeat: action.repeat, id: original.id, expect },
  };
}

function focused(snapshot: WindowSnapshot): SnapshotNode | undefined {
  const matches = snapshot.nodes.filter((node) => !node.dup && node.states.includes("focused"));
  return matches.length === 1 ? matches[0] : undefined;
}

function sameTarget(before: SnapshotNode, after: SnapshotNode): boolean {
  return before.role === after.role && before.name === after.name && before.ctx === after.ctx;
}

/**
 * Sleight's measured click rule: press when offered; scrolled buttons use the
 * helper's click; other controls use its guarded pointer click.
 */
function clickOp(node: SnapshotNode): "press" | "click" | "click_point" {
  if (!node.actions.includes("press")) return "click_point";
  return node.role === "button" && node.states.includes("scrolled") ? "click" : "press";
}

function fail(message: string): Parsed<never> {
  return { ok: false, message };
}
