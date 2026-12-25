/**
 * What the user's approval is bound to: the control, its surroundings, and everything that
 * decides where the action goes. Unrelated live content (counters, feeds) is left out, so it
 * cannot cancel an approval; a changed draft, recipient, page or dialog still does.
 */
import type { ActInput, SnapshotNode, WindowSnapshot } from "../helper/models.js";
import { insideText } from "../observation/field.js";
import { windowTitle } from "../observation/render.js";
import { isPointInput } from "../policy/assess.js";
import { BOUNDARIES, isTextEntry, itemsAt, webAncestor } from "../policy/context.js";
import { pointsOf } from "../policy/pointing.js";

/** Large enough for a composer or form, small enough to leave out the page around it. */
const MAX_REGION_ITEMS = 60;
/** One of these is a complete unit: nothing outside it belongs to the control. */
const REGION_ENDS = new Set(["dialog", "sheet", "popover", "row"]);
const OVERLAYS = new Set(["dialog", "sheet", "popover", "menu"]);
const REGION_STATES = ["disabled", "checked", "selected"];

export type BoundPart =
  "session" | "page" | "target" | "region" | "fields" | "overlays" | "selection";

export type ApprovalBinding = {
  input: ActInput;
  regionId: string | null;
  evidence: Record<BoundPart, unknown>;
};

export function bindApproval(snapshot: WindowSnapshot, input: ActInput): ApprovalBinding {
  const regionId = approvalRegion(snapshot, input.id ?? listedAt(snapshot, input))?.id ?? null;
  return { input, regionId, evidence: gather(snapshot, input, regionId) };
}

/** The bound parts that differ now, with both sides for diagnostics; empty means still valid. */
export function changedParts(
  binding: ApprovalBinding,
  current: WindowSnapshot,
): Array<{ part: BoundPart; before: unknown; after: unknown }> {
  const now = gather(current, binding.input, binding.regionId);
  return (Object.keys(now) as BoundPart[])
    .filter((part) => JSON.stringify(binding.evidence[part]) !== JSON.stringify(now[part]))
    .map((part) => ({ part, before: binding.evidence[part], after: now[part] }));
}

/** The largest small-enough container around the control, such as its composer, form or row. */
export function approvalRegion(snapshot: WindowSnapshot, id: string | null): SnapshotNode | null {
  const target = find(snapshot, id);
  if (!target) return null;
  const byIndex = new Map(snapshot.nodes.map((node) => [node.i, node]));
  let region = target;
  let branch = target;
  for (;;) {
    const parent = branch.parent === null ? undefined : byIndex.get(branch.parent);
    if (!parent || BOUNDARIES.has(parent.role)) return region;
    if (itemsIn(snapshot, parent).length > MAX_REGION_ITEMS) return region;
    if (parent.id !== null) region = parent;
    if (REGION_ENDS.has(parent.role)) return region;
    branch = parent;
  }
}

/** The container and everything inside it, in order. */
export function itemsIn(snapshot: WindowSnapshot, container: SnapshotNode): SnapshotNode[] {
  const inside = new Set([container.i]);
  return snapshot.nodes.filter((node) => {
    if (node.i === container.i) return true;
    if (node.parent === null || !inside.has(node.parent)) return false;
    inside.add(node.i);
    return !node.dup;
  });
}

function gather(
  snapshot: WindowSnapshot,
  input: ActInput,
  regionId: string | null,
): Record<BoundPart, unknown> {
  const items = snapshot.nodes.filter((node) => !node.dup);
  const target = find(snapshot, input.id);
  const region = find(snapshot, regionId);
  const web = target && webAncestor(snapshot, target);
  // A key goes wherever the keyboard is; a click or typing names its own control.
  const targetStates = ["disabled", "hidden", "checked", "selected"];
  if (input.op === "key") targetStates.push("focused");
  return {
    session: [snapshot.session, snapshot.pid, snapshot.window],
    page: [stableTitle(windowTitle(snapshot)), stableTitle(web?.name ?? "")],
    // A menu command, and the keys of a timeline, go to whatever has the keyboard.
    target:
      input.op === "menu" || input.op === "timeline"
        ? items.filter((node) => node.states.includes("focused")).map((node) => node.id)
        : isPointInput(input)
          ? pointsOf(input).map(([x, y]) =>
              itemsAt(snapshot, x, y)
                .filter((node) => !BOUNDARIES.has(node.role))
                .map((node) => [...describe(node, targetStates), node.ctx]),
            )
          : target && [...describe(target, targetStates), target.ctx],
    region:
      region &&
      itemsIn(snapshot, region)
        .map((node) => describe(node, REGION_STATES))
        .filter(([, , name, value, states]) => name || value || states.length > 0),
    // Every field in the window: a recipient or address can sit far from the button. Names are
    // left out because placeholders rotate; the region covers the names that matter.
    fields: items
      .filter(isTextEntry)
      .map((node) => [node.id, node.role, node.value, insideText(snapshot, node)]),
    overlays: items
      .filter((node) => OVERLAYS.has(node.role))
      .map((node) => [node.id, node.role, node.name]),
    // Which chat, row or tab is open. Labels are left out: previews and tab titles are live.
    selection: items.filter((node) => node.states.includes("selected")).map((node) => node.id),
  };
}

/** The innermost item with an ID where a pointer input starts: the row an icon sits in. */
function listedAt(snapshot: WindowSnapshot, input: ActInput): string | null {
  const [start] = isPointInput(input) ? pointsOf(input) : [];
  return (start && itemsAt(snapshot, ...start).find((node) => node.id !== null)?.id) ?? null;
}

function describe(
  node: SnapshotNode,
  states: string[],
): [string | null, string, string | null, string | null, string[]] {
  return [
    node.id,
    node.role,
    node.name,
    node.value,
    node.states.filter((state) => states.includes(state)),
  ];
}

function find(snapshot: WindowSnapshot, id: string | null): SnapshotNode | null {
  if (id === null) return null;
  return snapshot.nodes.find((node) => node.id === id && !node.dup) ?? null;
}

/** Unread counts and Chrome's memory notice change by themselves. */
function stableTitle(title: string): string {
  return title
    .replace(/^\(\d+\+?\)\s*/, "")
    .replace(/ - (?:High memory|Memory) usage - [\d.,]+ [KMG]B/, "");
}
