import type { SnapshotNode, WindowSnapshot } from "../helper/models.js";
import type { LocalContext } from "./models.js";

const MAX_ANCESTORS = 4;
const MAX_CONTAINER_CHILDREN = 12;
const MAX_NEARBY_TEXT = 6;
const CONTAINERS = new Set(["group", "row", "cell", "dialog", "sheet", "popover"]);
const BOUNDARIES = new Set(["window", "web", "scroll", "document"]);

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

export function isTextEntry(node: SnapshotNode): boolean {
  return (
    ["field", "textarea", "search", "password", "combo"].includes(node.role) ||
    node.states.includes("editable")
  );
}
