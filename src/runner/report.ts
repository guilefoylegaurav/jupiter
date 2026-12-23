/** What the model and the activity display are told about one action. Pure. */
import { wrapScreen } from "../agent/prompt.js";
import type { Expect, SnapshotNode, WindowSnapshot } from "../helper/models.js";
import { renderChanges, type Change } from "../observation/diff.js";
import { renderNode, renderSnapshot } from "../observation/render.js";
import { scrollArea } from "../policy/context.js";
import type { Activity } from "../ui/models.js";
import type { InputAction } from "./action.js";
import { describeControl } from "./approval.js";

/** Above this many changed lines, or half the window, the model gets the whole window. */
const MAX_DIFF_LINES = 40;
/** Items listed as newly in view after one scroll. */
const MAX_IN_VIEW = 80;

/** Labels only; typed text never reaches the activity display. */
export function dispatchActivity(action: InputAction, node: SnapshotNode | null): Activity {
  const label = node ? describeControl(node).label : null;
  if (action.tool === "type") return { kind: "typing", field: label };
  if (action.tool === "key") return { kind: "key", key: action.combo.trim().toLowerCase() };
  if (action.tool === "scroll" || action.tool === "show") return { kind: "scrolling" };
  if (action.tool === "menu") return { kind: "menu", item: action.path.at(-1) ?? "" };
  if (action.tool === "right_click") return { kind: "right-clicking", control: label };
  return { kind: "clicking", control: label };
}

export function windowText(snapshot: WindowSnapshot): string {
  return `The window now:\n${wrapScreen(renderSnapshot(snapshot))}`;
}

/** For the model: IDs only; screen text reaches it only inside screen boundaries. */
export function receipt(action: InputAction): string {
  if (action.tool === "click") return `clicked ${action.id}`;
  if (action.tool === "double_click") return `double-clicked ${action.id}`;
  if (action.tool === "right_click") return `right-clicked ${action.id}`;
  if (action.tool === "show") return `scrolled ${action.id} into view`;
  if (action.tool === "scroll") return `scrolled ${action.direction} at ${action.id}`;
  if (action.tool === "menu") return `chose menu ${JSON.stringify(action.path)}`;
  if (action.tool === "type") {
    return `typed ${JSON.stringify(action.text)}${action.id ? ` into ${action.id}` : ""}`;
  }
  return `pressed ${action.combo}${action.repeat > 1 ? ` ×${String(action.repeat)}` : ""}`;
}

export function changesText(changes: Change[], after: WindowSnapshot): string {
  if (changes.length === 0) return "No change in the window.";
  // Additions alone are never longer than the window; a context menu can add 50 lines.
  const added = changes.every((change) => change.kind === "added");
  if (!added && (changes.length > MAX_DIFF_LINES || changes.length > after.nodes.length / 2)) {
    return `Most of the window changed. The window now:\n${wrapScreen(renderSnapshot(after))}`;
  }
  return `Changes:\n${wrapScreen(renderChanges(changes).join("\n"))}`;
}

/**
 * After scrolling, what came into view and any other change. The model already has the items
 * that went out of view; a long page would otherwise repeat most of itself on every scroll.
 */
export function scrollText(
  changes: Change[],
  before: WindowSnapshot,
  after: WindowSnapshot,
): string {
  const earlier = new Map(before.nodes.map((node) => [node.id, node]));
  const appeared = after.nodes.filter((node) => {
    const old = node.id === null || node.dup ? undefined : earlier.get(node.id);
    return old && (node.name ?? node.value) && !isInView(old, before) && isInView(node, after);
  });
  const others = changes.filter(
    (change) => change.kind !== "changed" || !onlyMoved(change.before, change.after),
  );
  const parts: string[] = [];
  if (appeared.length > 0) {
    const lines = appeared.slice(0, MAX_IN_VIEW).map(renderNode);
    const more = appeared.length - lines.length;
    if (more > 0) lines.push(`… and ${String(more)} more`);
    parts.push(`Now in view:\n${wrapScreen(lines.join("\n"))}`);
  }
  if (others.length > 0) parts.push(changesText(others, after));
  return parts.length > 0 ? parts.join("\n") : "Nothing else changed.";
}

const VIEW_STATES = ["scrolled", "offscreen", "hidden"];

/** Chrome squashes items outside the visible page to a sliver on its edge without saying so. */
function isInView(node: SnapshotNode, snapshot: WindowSnapshot): boolean {
  if (!node.frame || node.states.some((state) => VIEW_STATES.includes(state))) return false;
  const { x, y, w, h } = node.frame;
  const area = scrollArea(snapshot, node).frame ?? { x: 0, y: 0, ...sizeOf(snapshot) };
  const { w: windowWidth, h: windowHeight } = sizeOf(snapshot);
  const width = Math.min(x + w, area.x + area.w, windowWidth) - Math.max(x, area.x, 0);
  const height = Math.min(y + h, area.y + area.h, windowHeight) - Math.max(y, area.y, 0);
  return width > 1 && height > 1;
}

/** Item positions are relative to the window's own corner. */
function sizeOf(snapshot: WindowSnapshot): { w: number; h: number } {
  return { w: snapshot.frame.w, h: snapshot.frame.h };
}

function onlyMoved(before: SnapshotNode, after: SnapshotNode): boolean {
  const rest = (node: SnapshotNode): string =>
    JSON.stringify([
      node.role,
      node.name,
      node.value,
      node.states.filter((state) => !VIEW_STATES.includes(state)),
    ]);
  return rest(before) === rest(after);
}

export function expectText(sig: Expect): string {
  return `${sig.role} ${JSON.stringify(sig.name)}`;
}
