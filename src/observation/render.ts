import type { SnapshotNode, WindowSnapshot } from "../helper/models.js";

/** First-pass text view of a snapshot: one indented line per node. */
export function renderSnapshot(snapshot: WindowSnapshot): string {
  const depths = nodeDepths(snapshot.nodes);
  const header = `window ${String(snapshot.window)} "${windowTitle(snapshot)}" (${String(snapshot.nodes.length)} nodes)`;
  const lines = snapshot.nodes.map((node) => "  ".repeat(depths[node.i] ?? 0) + renderNode(node));
  return [header, ...lines].join("\n");
}

/** The helper's own title can lag behind the page; the window item is read with the rest. */
export function windowTitle(snapshot: WindowSnapshot): string {
  const root = snapshot.nodes.find((node) => node.parent === null && node.role === "window");
  return root?.name || snapshot.title;
}

/** One item as a line, the same in a full window and in a diff. */
export function renderNode(node: SnapshotNode): string {
  const parts = [node.id ?? "--", node.role];
  if (node.name) parts.push(JSON.stringify(node.name));
  if (node.value !== null && node.value !== "") parts.push(`= ${JSON.stringify(node.value)}`);
  if (node.states.length > 0) parts.push(`[${node.states.join(" ")}]`);
  return parts.join(" ");
}

/** The helper lists parents before their children. */
function nodeDepths(nodes: SnapshotNode[]): number[] {
  const depths: number[] = [];
  for (const node of nodes) {
    depths[node.i] = node.parent === null ? 0 : (depths[node.parent] ?? 0) + 1;
  }
  return depths;
}
