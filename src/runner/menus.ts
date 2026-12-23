/** The app's menu bar: what the model is shown, and which item a requested path means. */
import type { Parsed } from "../agent/tools.js";
import type { ActInput, MenuEntry, WindowSnapshot } from "../helper/models.js";

/** History and bookmark menus can hold hundreds of items. */
const MAX_LISTED = 150;
/** Worth a second look: apps enable their items a moment after a selection changes. */
export const DISABLED = "That menu item is disabled right now.";

/** One menu's items, or only the menu names: some menus hold private history. */
export function renderMenus(entries: MenuEntry[], menu: string | null): string {
  const names = [...new Set(entries.map((entry) => entry.path[0] ?? ""))];
  if (menu === null) return `menus: ${names.map(quote).join(", ")}`;
  const items = entries.filter((entry) => same(entry.path[0] ?? "", menu));
  if (items.length === 0) {
    return `no menu ${quote(menu)}; the app has: ${names.map(quote).join(", ")}`;
  }
  const lines = items.slice(0, MAX_LISTED).map((entry) => {
    const shortcut = entry.shortcut === null ? "" : ` (${entry.shortcut})`;
    return `${JSON.stringify(entry.path)}${shortcut}${entry.enabled ? "" : " [disabled]"}`;
  });
  const rest = items.length - lines.length;
  return [...lines, ...(rest > 0 ? [`… and ${String(rest)} more`] : [])].join("\n");
}

/**
 * Binds a menu command to one enabled item and to the focus and selection it was planned on:
 * a menu command has no target of its own, it acts on whatever is focused or selected.
 */
export function prepareMenu(
  path: readonly string[],
  entries: MenuEntry[],
  evidence: { planned: WindowSnapshot; latest: WindowSnapshot; current: WindowSnapshot },
): Parsed<ActInput> {
  const { planned, latest, current } = evidence;
  if (planned.session !== current.session || planned.window !== current.window) {
    return fail("The helper session or window changed. Read and replan.");
  }
  if (actsOn(latest) !== actsOn(current)) {
    return fail(
      "The focus or selection changed, and a menu command acts on it. Check the window, then replan.",
    );
  }
  const matches = entries.filter(
    (entry) =>
      entry.path.length === path.length &&
      entry.path.every((title, depth) => same(title, path[depth] ?? "")),
  );
  const [item, ...others] = matches;
  if (!item) return fail("There is no such menu item. Use menus to see the exact titles.");
  if (others.length > 0) return fail("Several menu items have these titles.");
  if (!item.enabled) return fail(DISABLED);
  return { ok: true, value: { op: "menu", id: null, path: item.path } };
}

function actsOn(snapshot: WindowSnapshot): string {
  return JSON.stringify(
    ["focused", "selected"].map((state) =>
      snapshot.nodes
        // A closing menu still lists its chosen item as selected.
        .filter((node) => !node.dup && node.role !== "menuitem" && node.states.includes(state))
        .map((node) => node.id),
    ),
  );
}

/** The helper matches titles the same way. */
function same(title: string, wanted: string): boolean {
  const normal = (text: string): string => text.trim().replaceAll("...", "…").toLowerCase();
  return normal(title) === normal(wanted);
}

function quote(text: string): string {
  return JSON.stringify(text);
}

function fail(message: string): Parsed<never> {
  return { ok: false, message };
}
