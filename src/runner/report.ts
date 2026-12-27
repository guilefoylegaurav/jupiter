/** What the model and the activity display are told about one action. Pure. */
import { wrapScreen } from "../agent/prompt.js";
import type { Expect, SnapshotNode, WindowSnapshot } from "../helper/models.js";
import { renderChanges, type Change } from "../observation/diff.js";
import { renderNode, renderSnapshot } from "../observation/render.js";
import { scrollArea } from "../policy/context.js";
import type { Activity } from "../ui/models.js";
import type { InputAction, Position } from "./action.js";
import { describeControl } from "./approval.js";

/** Above this many changed lines, or half the window, the model gets the whole window. */
const MAX_DIFF_LINES = 40;
/** Items listed as newly in view after one scroll. */
const MAX_IN_VIEW = 80;

/** Labels only; typed text never reaches the activity display. */
export function dispatchActivity(action: InputAction, node: SnapshotNode | null): Activity {
  const label = node ? describeControl(node).label : null;
  switch (action.tool) {
    case "type":
    case "paste":
    case "set_value":
      return { kind: "typing", field: label };
    case "key":
      return { kind: "key", key: action.combo.trim().toLowerCase() };
    case "scroll":
    case "scroll_at":
    case "show":
      return { kind: "scrolling" };
    case "menu":
      return { kind: "menu", item: action.path.at(-1) ?? "" };
    case "click":
    case "double_click":
      return { kind: "clicking", control: label };
    case "right_click":
      return { kind: "right-clicking", control: label };
    case "click_at":
      return { kind: action.button === "right" ? "right-clicking" : "clicking", control: label };
    case "select":
    case "select_text":
    case "focus":
      return { kind: "selecting", control: label };
    case "hover":
    case "hover_at":
      return { kind: "hovering", control: label };
    case "drag":
      return { kind: "dragging" };
    case "timeline":
      return { kind: "playing" };
    case "place_window":
      return { kind: "moving-window" };
  }
}

/** What the no-effect guard counts by; null where a repeat is not the same attempt again. */
export function targetKey(action: InputAction): string | null {
  switch (action.tool) {
    case "key":
    case "timeline":
    case "place_window":
      return null;
    case "menu":
      return `menu ${action.path.join(" > ")}`;
    case "click_at":
    case "scroll_at":
    case "hover_at":
      return `position ${at(action)}`;
    case "drag":
      return `position ${at(action.from)} to ${at(action.to)}`;
    default:
      return action.id;
  }
}

function at({ x, y }: Position): string {
  return `${String(x)},${String(y)}`;
}

export function windowText(snapshot: WindowSnapshot): string {
  return `The window now:\n${wrapScreen(renderSnapshot(snapshot), "window")}`;
}

/**
 * For the model: IDs, positions and its own words only; screen text reaches it only inside
 * screen boundaries.
 */
export function receipt(action: InputAction): string {
  switch (action.tool) {
    case "click":
      return `clicked ${action.id}`;
    case "double_click":
      return `double-clicked ${action.id}`;
    case "right_click":
      return `right-clicked ${action.id}`;
    case "click_at": {
      const how = action.button === "right" ? "right-clicked" : "clicked";
      return `${how} at ${at(action)}${action.count === 2 ? " twice" : ""}`;
    }
    case "show":
      return `scrolled ${action.id} into view`;
    case "scroll":
      return `scrolled ${action.direction} at ${action.id}`;
    case "scroll_at":
      return `scrolled ${action.direction} at ${at(action)}`;
    case "menu":
      return `chose menu ${JSON.stringify(action.path)}`;
    case "type":
      return `typed ${JSON.stringify(action.text)}${action.id ? ` into ${action.id}` : ""}`;
    case "paste":
      return `pasted ${JSON.stringify(action.text)} into ${action.id}`;
    case "set_value":
      return `replaced the text of ${action.id} with ${JSON.stringify(action.text)}`;
    case "select_text":
      return `selected ${JSON.stringify(action.text)} in ${action.id}`;
    case "select":
      return `selected ${action.id}`;
    case "focus":
      return `focused ${action.id}`;
    case "hover":
      return `hovered over ${action.id}`;
    case "hover_at":
      return `hovered at ${at(action)}`;
    case "drag":
      return `dragged from ${at(action.from)} to ${at(action.to)}`;
    case "timeline":
      return `played a timeline of ${String(action.events.length)} event lines`;
    case "place_window":
      return `place_window ${action.where}`;
    case "key":
      return `pressed ${action.combo}${action.repeat > 1 ? ` ×${String(action.repeat)}` : ""}`;
  }
}

export function changesText(changes: Change[], after: WindowSnapshot): string {
  if (changes.length === 0) return "No change in the window.";
  // Additions alone are never longer than the window; a context menu can add 50 lines.
  const added = changes.every((change) => change.kind === "added");
  if (!added && (changes.length > MAX_DIFF_LINES || changes.length > after.nodes.length / 2)) {
    return `Most of the window changed. The window now:\n${wrapScreen(renderSnapshot(after), "window")}`;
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
