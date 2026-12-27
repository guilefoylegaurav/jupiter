/** Turns an action into a question: bounded labels and the text that would be sent, never IDs. */
import type { ActInput, SnapshotNode, WindowSnapshot } from "../helper/models.js";
import { comparable, fieldText, insideText, type FieldText } from "../observation/field.js";
import { windowTitle } from "../observation/render.js";
import { isPointInput, isSecretLabel } from "../policy/assess.js";
import { contextNames, describeLocalContext, isTextEntry, itemsAt } from "../policy/context.js";
import type { Assessment } from "../policy/models.js";
import { pointsOf } from "../policy/pointing.js";
import type { InputAction } from "./action.js";
import { approvalRegion, itemsIn } from "./approval-binding.js";
import type {
  ApprovalConcern,
  ApprovalContent,
  ApprovalControl,
  ApprovalRequest,
  ApprovalStep,
} from "./models.js";

const MAX_LABEL_CHARS = 80;
const MAX_WHERE_LABELS = 3;
const MAX_CONTENTS = 3;

/** Hush role words in plain language; anything else is just a "control". */
const ROLE_WORDS = new Map([
  ["button", "button"],
  ["menubutton", "menu button"],
  ["disclosure", "disclosure button"],
  ["link", "link"],
  ["checkbox", "checkbox"],
  ["radio", "radio button"],
  ["switch", "switch"],
  ["field", "text field"],
  ["textarea", "text area"],
  ["search", "search field"],
  ["password", "password field"],
  ["combo", "combo box"],
  ["popup", "pop-up menu"],
  ["slider", "slider"],
  ["stepper", "stepper"],
  ["menu", "menu"],
  ["menuitem", "menu item"],
  ["tab", "tab"],
  ["row", "row"],
  ["cell", "cell"],
  ["heading", "heading"],
  ["text", "text"],
  ["image", "image"],
  ["scroll", "scroll area"],
]);

export function approvalRequest(options: {
  action: InputAction;
  input: ActInput;
  node: SnapshotNode | null;
  snapshot: WindowSnapshot;
  app: string;
  assessment: Assessment;
  canAllowApp: boolean;
  /** Everything typed so far in this run. */
  typed: readonly string[];
}): ApprovalRequest {
  const { action, input, node, snapshot, app, assessment, canAllowApp, typed } = options;
  const concern = approvalConcern(assessment);
  const sends = ["submit", "upload", "unclear", "replace"].includes(concern);
  return {
    step: approvalStep(action, input, node, snapshot),
    app,
    window: windowTitle(snapshot),
    concern,
    reason: assessment.reason,
    where: whereOf(input, node, snapshot),
    contents: sends ? approvalContents(snapshot, action, node, typed) : [],
    oneTimeOnly: !canAllowApp,
  };
}

export function describeControl(node: SnapshotNode): ApprovalControl {
  const label = node.name === null ? "" : plainLabel(node.name);
  return { label: label === "" ? null : label, role: ROLE_WORDS.get(node.role) ?? "control" };
}

/** Roughly where a position is. What lies there is only listed as nearby: it may be covered. */
function describeSpot(snapshot: WindowSnapshot, x: number, y: number): ApprovalControl {
  const third = (at: number, size: number, words: [string, string, string]): string =>
    words[at < size / 3 ? 0 : at < (size * 2) / 3 ? 1 : 2];
  const down = third(y, snapshot.frame.h, ["top", "middle", "bottom"]);
  const across = third(x, snapshot.frame.w, ["left", "center", "right"]);
  return { label: null, role: `spot at the ${down} ${across} of the window` };
}

/**
 * What approving would send: the filled-in fields around a button, the field Return is for, or
 * for a menu command every field, because it names no part of the window.
 */
function approvalContents(
  snapshot: WindowSnapshot,
  action: InputAction,
  node: SnapshotNode | null,
  typed: readonly string[],
): ApprovalContent[] {
  const region =
    node && (action.tool === "click" || action.tool === "double_click")
      ? approvalRegion(snapshot, node.id)
      : null;
  const items = region
    ? itemsIn(snapshot, region)
    : node
      ? [node]
      : snapshot.nodes.filter((item) => !item.dup);
  return (
    items
      .filter((item) => isTextEntry(item) && item.role !== "password")
      .filter((item) => !isSecretLabel(item.name ?? ""))
      .map((item) => ({ label: describeControl(item).label, ...fieldText(snapshot, item) }))
      .filter((field) => comparable(field.text) !== "")
      // A rich editor and the editable items inside it repeat the same text.
      .filter((field, i, all) => all.findIndex((other) => other.text === field.text) === i)
      .slice(0, MAX_CONTENTS)
      .map((field) => ({ ...field, typedThisRun: isTyped(field, typed) }))
  );
}

/** True only when nothing is left after taking out what this run typed. */
function isTyped(field: FieldText, typed: readonly string[]): boolean {
  let rest = comparable(field.text);
  const own = typed.map(comparable).filter(Boolean);
  if (field.clipped && own.some((text) => text.startsWith(rest))) return true;
  for (const text of own.sort((a, b) => b.length - a.length)) rest = rest.replaceAll(text, "");
  return rest === "";
}

function approvalStep(
  action: InputAction,
  input: ActInput,
  node: SnapshotNode | null,
  snapshot: WindowSnapshot,
): ApprovalStep {
  if (input.op === "timeline") return { kind: "timeline", events: input.events };
  if (input.op === "drag") {
    return {
      kind: "drag",
      from: describeSpot(snapshot, ...input.from),
      to: describeSpot(snapshot, ...input.to),
    };
  }
  if (input.op === "click_at") {
    const control = describeSpot(snapshot, input.x, input.y);
    if (input.button === "right") return { kind: "right_click", control };
    return { kind: input.count === 2 ? "double_click" : "click", control };
  }
  if (action.tool === "menu") return { kind: "menu", path: action.path.map(plainLabel) };
  const control = node ? describeControl(node) : null;
  const known = control ?? { label: null, role: "control" };
  switch (action.tool) {
    case "type":
    case "paste":
      return { kind: "type", text: action.text, control };
    case "set_value":
      return { kind: "replace", text: action.text, control: known };
    case "key":
      return {
        kind: "key",
        key: action.combo.trim().toLowerCase(),
        repeat: action.repeat,
        control,
      };
    case "click":
    case "double_click":
    case "right_click":
    case "select":
      return { kind: action.tool, control: known };
    default:
      throw new Error(`${action.tool} is always routine and never asks.`);
  }
}

function approvalConcern(assessment: Assessment): ApprovalConcern {
  switch (assessment.kind) {
    case "change":
      return assessment.effect;
    case "always-ask":
      return "security";
    case "unclear":
    case "pointing":
      return "unclear";
    case "routine":
    case "user-step":
      throw new Error("Only assessments that ask the user have an approval concern.");
  }
}

function whereOf(input: ActInput, node: SnapshotNode | null, snapshot: WindowSnapshot): string[] {
  if (node) return whereLabels(snapshot, node);
  if (!isPointInput(input) || input.op === "timeline") return selectedLabels(snapshot);
  const labels = pointsOf(input).flatMap(([x, y]) => {
    const items = itemsAt(snapshot, x, y).filter((item) => item.role !== "window");
    const own = items.map((item) => describeControl(item).label).find((label) => label !== null);
    return [...(own == null ? [] : [own]), ...(items[0] ? whereLabels(snapshot, items[0]) : [])];
  });
  return [...new Set(labels)].slice(0, MAX_WHERE_LABELS);
}

/** Nearby labels that place the control, excluding its own label. */
function whereLabels(snapshot: WindowSnapshot, node: SnapshotNode): string[] {
  const own = describeControl(node).label;
  const labels = contextNames(describeLocalContext(snapshot, node))
    .map(plainLabel)
    .filter((label) => label !== "" && label !== own);
  return [...new Set(labels)].slice(0, MAX_WHERE_LABELS);
}

/** What a menu command would act on, such as the file a Move to Trash would delete. */
function selectedLabels(snapshot: WindowSnapshot): string[] {
  const labels = snapshot.nodes
    .filter((node) => !node.dup && node.states.includes("selected"))
    .map((node) => plainLabel(node.name ?? insideText(snapshot, node)))
    .filter((label) => label !== "");
  return [...new Set(labels)].slice(0, MAX_WHERE_LABELS);
}

/** One line, bounded by characters rather than UTF-16 units. */
function plainLabel(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const chars = Array.from(flat);
  return chars.length > MAX_LABEL_CHARS ? `${chars.slice(0, MAX_LABEL_CHARS - 1).join("")}…` : flat;
}
