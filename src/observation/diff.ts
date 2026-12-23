/**
 * What one action changed: the window before it against the window after it. Pure.
 * Items are matched by ID; positions and unlabelled layout items are ignored as noise; text
 * read from pixels (no ID) is compared as lines.
 */

import type { SnapshotNode, WindowSnapshot } from "../helper/models.js";
import { renderNode } from "./render.js";

export type Change =
  | { kind: "changed"; before: SnapshotNode; after: SnapshotNode }
  | { kind: "added"; node: SnapshotNode }
  | { kind: "removed"; node: SnapshotNode };

/** Roles that mean an action opened something, as the model should hear it. */
const OPENERS: Partial<Record<string, string>> = {
  sheet: "a dialog",
  dialog: "a dialog",
  popover: "a popover",
  menu: "a menu",
};

/** Web apps replace these constantly; when they hold nothing readable they are not evidence. */
const LAYOUT = new Set(["group", "list", "table", "row", "column", "cell", "scroll", "other"]);
/** States that say something about an item, unlike `scrolled` or `hidden` on a wrapper. */
const MEANINGFUL_STATES = ["focused", "selected", "checked", "mixed", "expanded", "disabled"];

export function diffSnapshots(before: WindowSnapshot, after: WindowSnapshot): Change[] {
  return allChanges(before, after).filter((change) =>
    change.kind === "changed"
      ? !(isLayoutNoise(change.before) && isLayoutNoise(change.after))
      : !isLayoutNoise(change.node),
  );
}

function isLayoutNoise(node: SnapshotNode): boolean {
  return (
    LAYOUT.has(node.role) &&
    !node.name?.trim() &&
    !node.value?.trim() &&
    !node.states.some((state) => MEANINGFUL_STATES.includes(state))
  );
}

function allChanges(before: WindowSnapshot, after: WindowSnapshot): Change[] {
  const previous = new Map<string, SnapshotNode>();
  for (const node of before.nodes) if (node.id !== null) previous.set(node.id, node);

  const changes: Change[] = [];
  const present = new Set<string>();
  for (const node of after.nodes) {
    if (node.id === null) continue;
    present.add(node.id);
    const old = previous.get(node.id);
    if (old === undefined) changes.push({ kind: "added", node });
    else if (content(old) !== content(node))
      changes.push({ kind: "changed", before: old, after: node });
  }
  for (const node of before.nodes) {
    if (node.id !== null && !present.has(node.id)) changes.push({ kind: "removed", node });
  }
  return [...changes, ...textChanges(before.nodes, after.nodes)];
}

/** "a dialog", "a menu", ... when the action made one appear. */
export function openedBy(changes: Change[]): string | null {
  for (const change of changes) {
    const opened = change.kind === "added" ? OPENERS[change.node.role] : undefined;
    if (opened !== undefined) return opened;
  }
  return null;
}

/** `~` changed, `+` appeared, `-` disappeared. */
export function renderChanges(changes: Change[]): string[] {
  return changes.map((change) => {
    if (change.kind === "added") return `+ ${renderNode(change.node)}`;
    if (change.kind === "removed") return `- ${renderNode(change.node)}`;
    return `~ ${describeChange(change.before, change.after)}`;
  });
}

/** `e3 button: name "All Clear" → "Clear"`; an unchanged name is kept for context. */
function describeChange(before: SnapshotNode, after: SnapshotNode): string {
  const fields: string[] = [];
  if (before.name !== after.name) fields.push(`name ${quote(before.name)} → ${quote(after.name)}`);
  if (before.value !== after.value) {
    fields.push(`value ${quote(before.value)} → ${quote(after.value)}`);
  }
  const was = before.states.join(" ");
  const now = after.states.join(" ");
  if (was !== now) fields.push(`states [${was}] → [${now}]`);
  if (before.role !== after.role) fields.push(`role ${before.role} → ${after.role}`);
  const label = before.name === after.name && after.name ? ` ${quote(after.name)}` : "";
  return `${after.id ?? "--"} ${after.role}${label}: ${fields.join(", ")}`;
}

/** What the model can see of an item, without position. */
function content(node: SnapshotNode): string {
  return JSON.stringify([node.role, node.name, node.value, node.states]);
}

/** Items without an ID, matched by their rendered line; repeated lines count separately. */
function textChanges(before: SnapshotNode[], after: SnapshotNode[]): Change[] {
  const unmatched = new Map<string, SnapshotNode[]>();
  for (const node of before) {
    if (node.id !== null) continue;
    const line = renderNode(node);
    unmatched.set(line, [...(unmatched.get(line) ?? []), node]);
  }
  const changes: Change[] = [];
  for (const node of after) {
    if (node.id !== null) continue;
    const same = unmatched.get(renderNode(node));
    if (same !== undefined && same.length > 0) same.pop();
    else changes.push({ kind: "added", node });
  }
  for (const nodes of unmatched.values()) {
    for (const node of nodes) changes.push({ kind: "removed", node });
  }
  return changes;
}

function quote(text: string | null): string {
  return text === null ? "none" : JSON.stringify(text);
}
