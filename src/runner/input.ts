/** Bind model actions to observed destinations before assessment and helper delivery. */
import type { Parsed } from "../agent/tools.js";
import type { ActInput, Expect, SnapshotNode, WindowSnapshot } from "../helper/models.js";
import { isTextEntry, scrollArea, webAncestor } from "../policy/context.js";
import type { Direction, ItemAction } from "./action.js";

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
/** Containers that Mac apps mark as focused whether or not they have the keyboard. */
const FOCUS_NOISE = new Set(["cell", "row", "column", "group", "list", "tree", "table"]);
/** Scrolling over these can change their value instead of moving anything. */
export const WHEEL_CHANGES = new Set(["slider", "stepper", "popup", "combo"]);
/** One wheel line moves about this many points (measured in TextEdit and Chrome, 2026-12-23). */
const LINE_POINTS = { native: 10, web: 40 };
/** Part of the visible area one page moves, so the last lines stay in view. */
const PAGE_PART = 0.85;
const SUBMISSION = new Set(["enter", "return"]);
/** Hush's key parser names this key `enter` or `return`; send one spelling. */
const SUBMISSION_COMBO = "return";

export function prepareInput(
  action: ItemAction,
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
  const escapes = action.tool === "key" && action.combo.trim().toLowerCase() === "escape";
  const original = escapes
    ? openMenu(evidence.latest)
    : implicit
      ? focused(evidence.latest)
      : evidence.planned.nodes.find((node) => node.id === action.id && !node.dup);
  if (escapes && !original) return fail("Escape only closes an open menu, and none is open.");
  if (!original?.id || original.ctx === null) {
    return fail("The action has no uniquely identified, guardable destination. Read again.");
  }
  const current = evidence.current.nodes.find((node) => node.id === original.id && !node.dup);
  if (!current || !sameTarget(original, current)) {
    return fail("The destination changed or left the window. Read and replan.");
  }
  if (current.states.includes("hidden")) return fail("The destination is hidden.");
  if (current.states.includes("disabled") && !isPointerOnly(action, current)) {
    return fail("The destination is disabled.");
  }
  if (implicit && !escapes && focused(evidence.current)?.id !== original.id) {
    return fail("Keyboard focus changed. Read and replan.");
  }
  const expect: Expect = { role: original.role, name: original.name ?? "", ctx: original.ctx };
  if (action.tool !== "key") {
    return itemInput(action, {
      id: original.id,
      expect,
      planned: original,
      current,
      snapshot: evidence.current,
    });
  }
  if (escapes) {
    return {
      ok: true,
      value: { op: "key", combo: "escape", repeat: 1, id: original.id, expect },
    };
  }

  const combo = action.combo.trim().toLowerCase();
  if (["enter", "return", "space"].includes(combo) && ACTIVATABLE.has(current.role)) {
    if (action.repeat !== 1) return fail("Repeated activation needs separate observed actions.");
    // A guarded activation, not a key sent to whichever field gains focus.
    return { ok: true, value: singleClick(original, original.id, expect) };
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
      "The helper cannot bind this key or shortcut to its focused destination; Return is supported only in a focused text field. Use menu or click the actual control instead, or let the user perform the key.",
    );
  }
  return {
    ok: true,
    value: { op: "key", combo, repeat: action.repeat, id: original.id, expect },
  };
}

/** The input for one listed item, whose destination has been checked. */
function itemInput(
  action: Exclude<ItemAction, { tool: "key" }>,
  target: {
    id: string;
    expect: Expect;
    planned: SnapshotNode;
    current: SnapshotNode;
    snapshot: WindowSnapshot;
  },
): Parsed<ActInput> {
  const { id, expect, planned, current, snapshot } = target;
  switch (action.tool) {
    case "type":
      // Never send handle-free typing: the helper targets and validates this exact field.
      return { ok: true, value: { op: "type", text: action.text, id, expect } };
    case "paste":
    case "set_value":
    case "select_text":
      if (!isTextEntry(current)) return fail("That item is not a text field.");
      // Chrome accepts the helper's paste into a page and drops it (Gmail, 2026-12-27), and so
      // do Electron and WebKit pages (Cua's type_text notes). Refused before anything is sent.
      if (action.tool === "paste" && webAncestor(snapshot, current) !== null) {
        return fail(
          "paste does not reach fields inside web pages. Use type with the same full text, line breaks included; do not shorten it.",
        );
      }
      if (action.tool === "set_value" && !current.actions.includes("set_value")) {
        return fail("This field cannot be replaced at once. Select its text and type instead.");
      }
      return { ok: true, value: { op: action.tool, id, expect, text: action.text } };
    case "select":
      if (!current.actions.includes("select") && current.role !== "row") {
        return fail("That item cannot be selected this way. Use click.");
      }
      return { ok: true, value: { op: "select", id, expect } };
    case "focus":
      if (!current.actions.includes("focus") && !isTextEntry(current)) {
        return fail("That item cannot take the keyboard. Use click.");
      }
      return { ok: true, value: { op: "take_focus", id, expect } };
    case "click":
      return { ok: true, value: singleClick(planned, id, expect) };
    case "double_click":
      return { ok: true, value: { op: "click_point", id, expect, count: 2 } };
    case "hover":
    case "right_click":
    case "show":
      return { ok: true, value: { op: action.tool, id, expect } };
    case "scroll": {
      if (WHEEL_CHANGES.has(current.role)) {
        return fail("Scrolling over this control could change it. Scroll the area around it.");
      }
      const lines = pageLines(snapshot, current, action.direction);
      return { ok: true, value: { op: "scroll", id, expect, ...lines, repeat: action.pages } };
    }
  }
}

/**
 * Chrome marks a page as focused along with the item inside it, and keeps doing so while its
 * address bar has the keyboard. The address bar claims focus only when it really has it, so a
 * field outside the page wins. Mac sidebars mark every row's cell as focused, so a lone text
 * field among such containers wins too. Anything still ambiguous has no destination.
 */
function focused(snapshot: WindowSnapshot): SnapshotNode | undefined {
  const matches = snapshot.nodes.filter((node) => !node.dup && node.states.includes("focused"));
  if (matches.length === 1) return matches[0];
  const items = matches.filter((node) => node.role !== "web");
  if (items.length === 1) return items[0];
  const outside = items.filter((node) => webAncestor(snapshot, node) === null);
  const [field, ...others] = outside.filter((node) => !FOCUS_NOISE.has(node.role));
  return field && others.length === 0 && isTextEntry(field) ? field : undefined;
}

/** The outermost open menu; its submenus are listed inside it. */
function openMenu(snapshot: WindowSnapshot): SnapshotNode | undefined {
  return snapshot.nodes.find((node) => node.role === "menu" && !node.dup);
}

/** Wheel lines for one page. */
export function pageLines(
  snapshot: WindowSnapshot,
  target: SnapshotNode | null,
  direction: Direction,
): { dx: number; dy: number } {
  const area = (target && scrollArea(snapshot, target).frame) ?? snapshot.frame;
  const web = target !== null && (target.role === "web" || webAncestor(snapshot, target) !== null);
  const sideways = direction === "left" || direction === "right";
  const page = sideways ? Math.min(area.w, snapshot.frame.w) : Math.min(area.h, snapshot.frame.h);
  const points = page * PAGE_PART;
  const count = Math.max(1, Math.round(points / (web ? LINE_POINTS.web : LINE_POINTS.native)));
  const lines = direction === "up" || direction === "left" ? -count : count;
  return sideways ? { dx: lines, dy: 0 } : { dx: 0, dy: lines };
}

function sameTarget(before: SnapshotNode, after: SnapshotNode): boolean {
  return before.role === after.role && before.name === after.name && before.ctx === after.ctx;
}

/**
 * Photos marks every picture as disabled although clicking works. Such an item offers no
 * press to be disabled; a pointer click on one that really is inert does nothing.
 */
function isPointerOnly(action: ItemAction, node: SnapshotNode): boolean {
  // Neither presses the item: a context menu or a scroll works on a disabled one too.
  if (["right_click", "scroll", "show", "hover"].includes(action.tool)) return true;
  const clicks = action.tool === "click" || action.tool === "double_click";
  return clicks && !node.actions.includes("press") && !isTextEntry(node);
}

/**
 * Sleight's measured click rule: press when offered; scrolled buttons use the
 * helper's click; other controls use its guarded pointer click.
 */
function singleClick(node: SnapshotNode, id: string, expect: Expect): ActInput {
  if (!node.actions.includes("press")) return { op: "click_point", id, expect, count: 1 };
  const scrolled = node.role === "button" && node.states.includes("scrolled");
  return { op: scrolled ? "click" : "press", id, expect };
}

function fail(message: string): Parsed<never> {
  return { ok: false, message };
}
