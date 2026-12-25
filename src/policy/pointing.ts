/**
 * Assesses input at bare positions. The items listed there can only make the answer stricter:
 * something unlisted can lie on top, so no label proves such a click harmless.
 */
import type { PointInput, SnapshotNode, WindowSnapshot } from "../helper/models.js";
import { isTextEntry, itemsAt } from "./context.js";
import type { Assessment } from "./models.js";
import { TERMINAL_APP } from "./words.js";

/** Roles that do something when clicked, at whatever depth they lie under the position. */
const CONTROLS = new Set([
  "button",
  "menubutton",
  "disclosure",
  "link",
  "menuitem",
  "checkbox",
  "radio",
  "switch",
  "tab",
  "popup",
]);
const EVENT_POINT = /^(\d+(?:\.\d+)?),(\d+(?:\.\d+)?)$/;
const PRESSES_RETURN = /(?:^|[\s+])(?:return|enter)(?:\s|$)/iu;

/** What the ordinary rules say about an input to one listed item. */
export type AssessItem = (
  op: "click" | "double_click" | "type" | "return",
  node: SnapshotNode,
) => Assessment;

/** Every window position the input touches. */
export function pointsOf(input: PointInput): Array<[number, number]> {
  switch (input.op) {
    case "click_at":
    case "scroll_at":
    case "hover":
      return [[input.x, input.y]];
    case "drag":
      return [input.from, input.to];
    case "timeline":
      return input.events
        .flatMap((line) => line.split(/\s+/))
        .map((word) => EVENT_POINT.exec(word))
        .filter((match) => match !== null)
        .map((match) => [Number(match[1]), Number(match[2])]);
  }
}

export function assessPointing(
  input: PointInput,
  snapshot: WindowSnapshot,
  app: string,
  assessItem: AssessItem,
): Assessment {
  if (input.op === "scroll_at" || input.op === "hover") {
    return { kind: "routine", reason: "Scroll or point without pressing anything." };
  }
  if (input.op === "click_at" && input.button === "right" && !TERMINAL_APP.test(app)) {
    return { kind: "routine", reason: "Open a context menu; choosing from it is assessed next." };
  }
  const click = input.op === "click_at" && input.count === 2 ? "double_click" : "click";
  const found = pointsOf(input).flatMap(([x, y]) =>
    pressable(snapshot, x, y).map((node) => {
      // A timeline can put the caret somewhere and then type there.
      const typing = input.op === "timeline" && isTextEntry(node);
      return assessItem(typing ? "type" : click, node);
    }),
  );
  if (input.op === "timeline") {
    const focused = snapshot.nodes.filter(
      (node) => !node.dup && node.states.includes("focused") && isTextEntry(node),
    );
    found.push(...focused.map((node) => assessItem("type", node)));
    if (input.events.some((line) => PRESSES_RETURN.test(line))) {
      found.push(...focused.map((node) => assessItem("return", node)));
    }
  }
  const userStep = found.find(({ kind }) => kind === "user-step");
  if (userStep) return userStep;
  if (input.op === "timeline") {
    return {
      kind: "always-ask",
      reason: "This plays keys and pointer input that Kestrel can’t check one by one.",
    };
  }
  if (TERMINAL_APP.test(app)) {
    return { kind: "always-ask", reason: "This input goes to a terminal or shell." };
  }
  const strict =
    found.find(({ kind }) => kind === "always-ask") ?? found.find(({ kind }) => kind === "change");
  // A recognised change could run unasked in Auto mode; at a bare position it still asks.
  if (strict) return { kind: "always-ask", reason: strict.reason };
  return {
    kind: "unclear",
    reason:
      input.op === "drag"
        ? "Dragging can move, reorder or change things."
        : "Kestrel only sees a picture of this spot and can’t be sure what a click there does.",
  };
}

/** The controls at a position, and the innermost item whatever it is. */
function pressable(snapshot: WindowSnapshot, x: number, y: number): SnapshotNode[] {
  return itemsAt(snapshot, x, y).filter(
    (node, i) => i === 0 || CONTROLS.has(node.role) || isTextEntry(node),
  );
}
