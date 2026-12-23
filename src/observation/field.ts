/** What a text field holds, and how to compare it with typed text. Pure. */
import type { SnapshotNode, WindowSnapshot } from "../helper/models.js";

/** The helper cuts every value here; a longer text is only complete in the items inside. */
const VALUE_LIMIT = 300;

export type FieldText = { text: string; clipped: boolean };

export function fieldText(snapshot: WindowSnapshot, field: SnapshotNode): FieldText {
  const value = field.value ?? "";
  const clipped = Array.from(value).length >= VALUE_LIMIT;
  if (value !== "" && !clipped) return { text: value, clipped: false };
  const inside = insideText(snapshot, field);
  return inside.length > value.length ? { text: inside, clipped: false } : { text: value, clipped };
}

/** The readable text of the items inside, for rich editors. */
export function insideText(snapshot: WindowSnapshot, field: SnapshotNode): string {
  // Parents are listed before their children.
  const inside = new Set([field.i]);
  const parts: string[] = [];
  for (const node of snapshot.nodes) {
    if (node.parent === null || !inside.has(node.parent)) continue;
    inside.add(node.i);
    const text = node.value ?? node.name;
    if (text) parts.push(text);
  }
  return parts.join("\n");
}

/** Editors rewrap lines and curl quotes; neither makes it a different text. */
export function comparable(text: string): string {
  return text
    .replace(/[\s\p{Cf}]/gu, "")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"');
}
