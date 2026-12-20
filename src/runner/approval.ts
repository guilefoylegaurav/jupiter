/** Approval evidence stays in memory; only bounded, quoted context is shown to the user. */
import type { SnapshotNode, WindowSnapshot } from "../helper/models.js";
import { contextText, describeLocalContext } from "../policy/context.js";
import type { Action } from "./action.js";

export function approvalQuestion(options: {
  action: Exclude<Action, { tool: "read" }>;
  node: SnapshotNode | null;
  snapshot: WindowSnapshot;
  app: string;
  reason: string;
  canAllowApp: boolean;
}): string {
  const { action, node, snapshot, app, reason, canAllowApp } = options;
  const context = node ? contextText(describeLocalContext(snapshot, node)) : "";
  const once = canAllowApp ? "" : "\nOne-time approval only; Allow app cannot bypass this check.";
  return `${question(action, node)} in ${quote(app)} — ${quote(snapshot.title)}?\n${reason}${context ? `\nContext: ${quote(context.slice(0, 600))}` : ""}${once}`;
}

/** Ignore geometry/activity churn, but bind approval to content, identity, values, and focus. */
export function approvalBasis(snapshot: WindowSnapshot): string {
  return JSON.stringify({
    session: snapshot.session,
    pid: snapshot.pid,
    window: snapshot.window,
    title: snapshot.title,
    nodes: snapshot.nodes
      .filter((node) => !node.dup)
      .map((node) => [
        node.id,
        node.parent,
        node.role,
        node.name,
        node.value,
        node.ctx,
        node.states.filter((state) =>
          ["focused", "editable", "disabled", "hidden", "checked", "selected"].includes(state),
        ),
      ]),
  });
}

function question(action: Exclude<Action, { tool: "read" }>, node: SnapshotNode | null): string {
  const item = node ? `${node.role} ${quote(node.name ?? "")} (${node.id ?? "--"})` : "";
  if (action.tool === "click") return `Click ${item}`;
  if (action.tool === "type") return `Type ${quote(action.text)}${item ? ` into ${item}` : ""}`;
  return `Press ${quote(action.combo)}${action.repeat > 1 ? ` ×${String(action.repeat)}` : ""}${item ? ` on ${item}` : ""}`;
}

/** Escape terminal controls and invisible direction overrides, without altering delivered text. */
function quote(value: string): string {
  return JSON.stringify(value).replace(/[\p{Cf}\u2028\u2029]/gu, (char) => {
    const code = char.codePointAt(0);
    if (code === undefined) throw new Error("Expected an approval-display character.");
    return `\\u{${code.toString(16)}}`;
  });
}
