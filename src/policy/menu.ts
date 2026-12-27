/** Assesses a menu bar item by its titles. In Ask mode, anything not recognised as harmless asks. */
import type { WindowSnapshot } from "../helper/models.js";
import type { Assessment } from "./models.js";
import {
  DELETE,
  GRANT,
  PAYMENT,
  RUNNABLE,
  SECURITY,
  SUBMIT,
  TERMINAL_APP,
  UPLOAD,
} from "./words.js";

/** Menu words for losing content that rarely appear on buttons. */
const LOSES_CONTENT = /\b(clear|empty|reset|revert)\b/iu;
/** Changes what is shown or selected, or opens an empty window; the content stays as it is. */
const HARMLESS =
  /^(?:zoom(?: in| out)?|actual size|(?:enter|exit|toggle) full ?screen|(?:show|hide) .+|back|forward|reload(?: this page)?|refresh|minimi[sz]e(?: all)?|bring all to front|about .+|copy|select (?:all|none)|deselect all|find(?: next| previous)?|use selection for find|jump to selection|as (?:icons|list|columns|gallery)|new(?: .+)?|open|bigger|smaller)$/iu;
/** Ordinary editing, like typing: the app can undo it. */
const EDITING =
  /^(?:(?:undo|redo)(?: .+)?|cut|paste(?: and match style)?|bold|italic|underline|strikethrough)$/iu;
/** By macOS convention the item only opens a dialog, whose own buttons are assessed in turn. */
const OPENS_DIALOG = /(?:…|\.\.\.)$/u;

export function assessMenu(
  path: readonly string[],
  snapshot: WindowSnapshot,
  app: string,
): Assessment {
  // The first title only names the menu ("File"); submenu titles can carry the meaning.
  const meaning = path.slice(1).join(" ");
  const item = path.at(-1)?.trim() ?? "";
  if (PAYMENT.test(meaning) || GRANT.test(meaning)) {
    return {
      kind: "user-step",
      reason: "This menu item appears to make a payment or grant access.",
    };
  }
  if (SECURITY.test(meaning)) {
    return { kind: "always-ask", reason: "This menu item changes a security setting." };
  }
  if (TERMINAL_APP.test(app) && !HARMLESS.test(item)) {
    return { kind: "always-ask", reason: "This menu command goes to a terminal or shell." };
  }
  if (DELETE.test(meaning) || LOSES_CONTENT.test(meaning)) {
    return {
      kind: "change",
      effect: "delete",
      reason: "The menu item mentions deleting or clearing.",
    };
  }
  if (UPLOAD.test(meaning)) {
    return { kind: "change", effect: "upload", reason: "The menu item mentions uploading." };
  }
  if (SUBMIT.test(meaning)) {
    return {
      kind: "change",
      effect: "submit",
      reason: "The menu item suggests sending, submitting, or saving.",
    };
  }
  if (/^open$/iu.test(item) && opensProgram(snapshot)) {
    return { kind: "unclear", reason: "Opening the selected file may run a program." };
  }
  if (HARMLESS.test(item) || EDITING.test(item) || OPENS_DIALOG.test(item)) {
    return { kind: "routine", reason: "A familiar menu item with no sensitive effect detected." };
  }
  return { kind: "unclear", reason: "It isn’t a menu item Jupiter recognises." };
}

/** Whether anything selected, or named inside the selection, runs when opened. */
function opensProgram(snapshot: WindowSnapshot): boolean {
  const inside = new Set<number>();
  return snapshot.nodes.some((node) => {
    const selected =
      node.states.includes("selected") || (node.parent !== null && inside.has(node.parent));
    if (!selected) return false;
    inside.add(node.i);
    return [node.name, node.value].some((label) => RUNNABLE.test(label?.trim() ?? ""));
  });
}
