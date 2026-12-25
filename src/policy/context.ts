import type { SnapshotNode, WindowSnapshot } from "../helper/models.js";
import type { LocalContext } from "./models.js";

const MAX_ANCESTORS = 4;
const MAX_CONTAINER_CHILDREN = 12;
const MAX_NEARBY_TEXT = 6;
const CONTAINERS = new Set(["group", "row", "cell", "dialog", "sheet", "popover"]);
export const BOUNDARIES = new Set(["window", "web", "scroll", "document"]);

/** Structural neighbours only. Never scan an entire page for sensitive words. */
export function describeLocalContext(snapshot: WindowSnapshot, target: SnapshotNode): LocalContext {
  const nodes = new Map(snapshot.nodes.map((node) => [node.i, node]));
  const ancestors: SnapshotNode[] = [];
  const nearby: SnapshotNode[] = [];
  let branch = target;
  for (let depth = 0; depth < MAX_ANCESTORS; depth++) {
    const parent = branch.parent === null ? undefined : nodes.get(branch.parent);
    if (!parent || BOUNDARIES.has(parent.role)) break;
    ancestors.push(parent);
    const children = snapshot.nodes.filter(
      (node) => node.parent === parent.i && !node.dup && !node.states.includes("hidden"),
    );
    if (CONTAINERS.has(parent.role) && children.length <= MAX_CONTAINER_CHILDREN) {
      for (const child of children) {
        if (child.role === "text" && child.name && nearby.length < MAX_NEARBY_TEXT) {
          nearby.push(child);
        }
      }
    }
    if (["dialog", "sheet", "popover"].includes(parent.role)) break;
    branch = parent;
  }
  return { target, ancestors, nearby };
}

/** Names only: field values are not labels and may contain secrets or arbitrary prose. */
export function contextNames(context: LocalContext): string[] {
  const names = [...context.ancestors, ...context.nearby]
    .map((node) => node.name ?? "")
    .filter(Boolean);
  return [...new Set(names)];
}

export function contextText(context: LocalContext): string {
  return contextNames(context).join("\n");
}

/**
 * A focused scroll area with nothing readable inside: an editor that draws its own document
 * and hides it from accessibility, like Pages. Typed text cannot be observed there.
 */
export function isEditorSurface(snapshot: WindowSnapshot, node: SnapshotNode): boolean {
  return (
    node.role === "scroll" &&
    node.states.includes("focused") &&
    !snapshot.nodes.some((child) => child.parent === node.i)
  );
}

/** The scroll area or page that moves when the wheel turns over this item; else the item. */
export function scrollArea(snapshot: WindowSnapshot, node: SnapshotNode): SnapshotNode {
  const byIndex = new Map(snapshot.nodes.map((item) => [item.i, item]));
  let current: SnapshotNode | undefined = node;
  while (current) {
    if (current.role === "scroll" || current.role === "web") return current;
    current = current.parent === null ? undefined : byIndex.get(current.parent);
  }
  return node;
}

/**
 * Every listed item at a window position, smallest first. The window text does not say which
 * one is drawn on top, and something unlisted can cover them all.
 */
export function itemsAt(snapshot: WindowSnapshot, x: number, y: number): SnapshotNode[] {
  const found: Array<{ node: SnapshotNode; area: number }> = [];
  for (const node of snapshot.nodes) {
    const { frame } = node;
    if (!frame || node.dup) continue;
    if (node.states.some((state) => ["hidden", "offscreen", "scrolled"].includes(state))) continue;
    const inside = x >= frame.x && x < frame.x + frame.w && y >= frame.y && y < frame.y + frame.h;
    if (inside) found.push({ node, area: frame.w * frame.h });
  }
  // Of equal frames the later one is the inner one.
  return found
    .reverse()
    .sort((a, b) => a.area - b.area)
    .map(({ node }) => node);
}

/** The web page an item belongs to; null for the browser's own controls and native apps. */
export function webAncestor(snapshot: WindowSnapshot, node: SnapshotNode): SnapshotNode | null {
  const byIndex = new Map(snapshot.nodes.map((item) => [item.i, item]));
  let current = node.parent === null ? undefined : byIndex.get(node.parent);
  while (current) {
    if (current.role === "web") return current;
    current = current.parent === null ? undefined : byIndex.get(current.parent);
  }
  return null;
}

export function isTextEntry(node: SnapshotNode): boolean {
  return (
    ["field", "textarea", "search", "password", "combo"].includes(node.role) ||
    node.states.includes("editable")
  );
}
