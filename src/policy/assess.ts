/**
 * A bounded heuristic, not a proof of safety. Uses Hush's actual role words and
 * observed controls; no model-declared risk, DOM assumptions, or extra model call.
 */
import type { ActInput, PointInput, SnapshotNode, WindowSnapshot } from "../helper/models.js";
import { fieldText } from "../observation/field.js";
import {
  contextText,
  describeLocalContext,
  isEditorSurface,
  isTextEntry,
  webAncestor,
} from "./context.js";
import { assessMenu } from "./menu.js";
import type { Assessment, LocalContext } from "./models.js";
import { assessPointing, type AssessItem } from "./pointing.js";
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

const CONSENT =
  /\b(consent|access request|app permissions|permission request|authorization|authorisation|app protection override|control your (?:mac|computer))\b/iu;
const GENERIC =
  /^(?:continue|confirm|ok|okay|yes|next|proceed|allow|accept|agree|close|确定|继续|同意)[.!…\s]*$/iu;
const MONEY = /[$€£¥₹]\s*\d|\b\d+(?:[.,]\d+)?\s*(?:USD|EUR|GBP|INR|dollars|euros)\b/iu;
const SECRET =
  /\b(password|passphrase|passcode|one[- ]time (?:code|password)|verification code|security code|authentication code|recovery code|backup code|card number|credit card|debit card|cvv|cvc|otp|pin|2fa code)\b|密码|验证码/iu;
const SECURITY_FLOW =
  /\b(firewall|system protections?|app protection|two[- ]factor authentication|security settings)\b/iu;
const TERMINAL_PANE = /\b(terminal|shell|command prompt|powershell)\b/iu;
/** Browser address bars and search boxes, by the field's own label only. */
const ADDRESS_BAR =
  /\b(?:address and search bar|address bar|location bar|url bar|smart search field|enter (?:an? )?(?:web )?address|search)\b/iu;
/** Chrome reads this keyboard hint out with every address suggestion; clicking opens it. */
const SUGGESTION_HINT = /,?\s*press tab then enter to remove suggestion\.?/iu;
const SUBMISSION = ["enter", "return"];
const POINT_OPS = ["click_at", "scroll_at", "hover", "drag", "timeline"];
/** Inputs that put text into a field. */
const WRITES = ["type", "paste", "set_value"];

/** Labels whose text must not be repeated on screen, whatever the field's role. */
export function isSecretLabel(name: string): boolean {
  return SECRET.test(name);
}

export function assess(input: ActInput, snapshot: WindowSnapshot, app: string): Assessment {
  if (input.op === "menu") return assessMenu(input.path, snapshot, app);
  if (input.op === "lane" || input.op === "unlane" || input.op === "hand_over") {
    return {
      kind: "routine",
      reason: "Move the window, or open another one of the app to work in.",
    };
  }
  if (isPointInput(input)) {
    return assessPointing(input, snapshot, app, (op, node) =>
      assessTarget(itemInput(op), node, snapshot, app),
    );
  }
  const target = input.id
    ? snapshot.nodes.find((node) => node.id === input.id && !node.dup)
    : undefined;
  if (!target) return unclear("Jupiter didn’t see where this input would go.");
  return assessTarget(input, target, snapshot, app);
}

/** An input to one item the window lists. */
function assessTarget(
  input: ActInput,
  target: SnapshotNode,
  snapshot: WindowSnapshot,
  app: string,
): Assessment {
  const context = describeLocalContext(snapshot, target);
  const name = target.name?.trim() ?? "";

  if (
    (WRITES.includes(input.op) || input.op === "select_text") &&
    (target.role === "password" || (target.role !== "search" && SECRET.test(name)))
  ) {
    return {
      kind: "user-step",
      reason: "Typing into a password, code, or payment field is your step.",
    };
  }
  if (input.op === "scroll" || input.op === "show") {
    return { kind: "routine", reason: "Scroll without changing anything." };
  }
  if (input.op === "hover" || input.op === "take_focus" || input.op === "select_text") {
    return { kind: "routine", reason: "Point, focus or select without changing anything." };
  }
  const text =
    input.op === "type" || input.op === "paste" || input.op === "set_value" ? input.text : null;
  if (input.op === "key" && input.combo === "escape" && target.role === "menu") {
    return { kind: "routine", reason: "Close an open menu." };
  }
  const terminal =
    TERMINAL_APP.test(app) ||
    [target, ...context.ancestors].some((node) => TERMINAL_PANE.test(node.name ?? ""));
  const editorSurface = isEditorSurface(snapshot, target);
  if (text !== null && hasControlCharacters(text)) {
    const multilineField = !terminal && (target.role === "textarea" || editorSurface);
    if (!multilineField || hasControlCharacters(text.replaceAll("\n", ""))) {
      return {
        kind: "user-step",
        reason:
          "Line breaks can only be typed into a large text area, and other control characters not at all. Enter this text yourself.",
      };
    }
  }
  if (
    terminal &&
    target.role !== "search" &&
    (text !== null || input.op === "key" || !isTextEntry(target))
  ) {
    return (
      protectedInTerminal(input, context) ?? {
        kind: "always-ask",
        reason: "This input goes to a terminal or shell.",
      }
    );
  }
  if (input.op === "right_click") {
    return { kind: "routine", reason: "Open a context menu; choosing from it is assessed next." };
  }
  if (input.op === "set_value") {
    // Where a table cell takes no value directly, Hush types it and presses Return.
    const cell = snapshot.nodes.find((node) => node.i === target.parent)?.role === "table";
    const committing = cell ? assessSubmission(context) : null;
    if (committing && committing.kind !== "routine") return committing;
    return assessReplacing(context, snapshot);
  }
  if (input.op === "paste") return assessTyping(context);
  if (input.op === "type") {
    if (editorSurface) return unclear("This editing area doesn’t show its text to Jupiter.");
    return input.text.includes("\n") ? assessMultiline(context) : assessTyping(context);
  }
  if (input.op === "key" && SUBMISSION.includes(input.combo.toLowerCase())) {
    return assessSubmission(context);
  }
  if (input.op === "key") return assessNavigation(input, target);
  const opens = input.op === "click_point" && input.count === 2;
  if (opens && [name, target.value?.trim() ?? ""].some((label) => RUNNABLE.test(label))) {
    return unclear("Opening this file may run a program.");
  }
  if (isTextEntry(target))
    return { kind: "routine", reason: "Focus an input field without typing." };
  if (target.role === "text" && target.name && addressBarFocused(snapshot)) {
    const label = target.name.replace(SUGGESTION_HINT, "");
    return assessActivation({ ...context, target: { ...target, name: label } });
  }
  return assessActivation(context);
}

/**
 * The user's own steps stay theirs in a terminal app too. Return is judged by the field alone,
 * because a terminal's output can mention passwords or payments anywhere.
 */
function protectedInTerminal(input: ActInput, context: LocalContext): Assessment | null {
  const { target } = context;
  if (input.op === "key") {
    const name = target.name ?? "";
    const secret = target.role === "password" || SECRET.test(name) || PAYMENT.test(name);
    return secret && SUBMISSION.includes(input.combo.toLowerCase())
      ? { kind: "user-step", reason: "Submitting a password, code, or payment form is your step." }
      : null;
  }
  if (WRITES.includes(input.op) || input.op === "right_click") return null;
  const activation = assessActivation(context);
  return activation.kind === "user-step" ? activation : null;
}

/** Stands for an input at a position. Never sent: only its kind is judged. */
function itemInput(op: Parameters<AssessItem>[0]): ActInput {
  const target = { id: "", expect: { role: "", name: "", ctx: "" } };
  if (op === "type") return { op, text: "", ...target };
  if (op === "return") return { op: "key", combo: "return", repeat: 1, ...target };
  return { op: "click_point", count: op === "double_click" ? 2 : 1, ...target };
}

export function isPointInput(input: ActInput): input is PointInput {
  return input.id === null && POINT_OPS.includes(input.op);
}

/** Chrome's suggestions show only then, and a page cannot give the address bar focus itself. */
function addressBarFocused(snapshot: WindowSnapshot): boolean {
  return snapshot.nodes.some(
    (node) =>
      node.role === "field" &&
      !node.dup &&
      node.states.includes("focused") &&
      ADDRESS_BAR.test(node.name ?? "") &&
      webAncestor(snapshot, node) === null,
  );
}

function assessTyping(context: LocalContext): Assessment {
  const { target } = context;
  if (target.role === "search") {
    return { kind: "routine", reason: "Type a search query, which is visible to the application." };
  }
  const unlabelled = !target.name && isTextEntry(target) && target.role !== "textarea";
  if (unlabelled && SECRET.test(contextText(context))) {
    return {
      kind: "user-step",
      reason: "This unlabelled field is next to a password, code, or payment label.",
    };
  }
  if (SECURITY.test(target.name ?? "") || SECURITY_FLOW.test(contextText(context))) {
    return { kind: "always-ask", reason: "This edits a security setting." };
  }
  if (!isTextEntry(target)) return unclear("The destination isn’t a recognized text field.");
  if (unlabelled) {
    return unclear("This field has no label saying what it’s for.");
  }
  return {
    kind: "routine",
    reason: "Edit an ordinary field; the app may observe or autosave typing.",
  };
}

/** Replacing loses what the field held, unless it was empty or only a search. */
function assessReplacing(context: LocalContext, snapshot: WindowSnapshot): Assessment {
  const typing = assessTyping(context);
  const { target } = context;
  if (typing.kind !== "routine" || target.role === "search") return typing;
  if (ADDRESS_BAR.test(target.name ?? "")) return typing;
  if (fieldText(snapshot, target).text.trim() === "") return typing;
  return { kind: "change", effect: "replace", reason: "The field already holds text." };
}

/** The helper types a line break as Return, so it carries the same risk as pressing it. */
function assessMultiline(context: LocalContext): Assessment {
  const submission = assessSubmission(context);
  if (submission.kind !== "change") return submission;
  return {
    ...submission,
    reason: "Line breaks are typed as Return, which may send what’s in the field.",
  };
}

/** Return in a focused text field: its effect depends on what the field is for. */
function assessSubmission(context: LocalContext): Assessment {
  const { target } = context;
  const name = target.name?.trim() ?? "";
  const nearby = contextText(context);
  if (target.role === "search") {
    return { kind: "routine", reason: "Submit a search or go to an address." };
  }
  if (
    target.role === "password" ||
    SECRET.test(name) ||
    SECRET.test(nearby) ||
    PAYMENT.test(`${name}\n${nearby}`)
  ) {
    return {
      kind: "user-step",
      reason: "Submitting a password, code, or payment form is your step.",
    };
  }
  if (!isTextEntry(target)) return unclear("Return here has no identified text field.");
  if (SECURITY.test(name) || SECURITY_FLOW.test(nearby)) {
    return {
      kind: "always-ask",
      reason: "Submitting a security setting requires one-time approval.",
    };
  }
  if (["field", "combo"].includes(target.role) && ADDRESS_BAR.test(name)) {
    return { kind: "routine", reason: "Submit a search or go to an address." };
  }
  if (!name && target.role !== "textarea") {
    return unclear("This field has no accessible label identifying what Return would submit.");
  }
  return {
    kind: "change",
    effect: "submit",
    reason: "Pressing Return here may send or submit what's in the field.",
  };
}

function assessNavigation(
  input: Extract<ActInput, { op: "key" }>,
  target: SnapshotNode,
): Assessment {
  const combo = input.combo.toLowerCase();
  if (["tab", "shift+tab"].includes(combo)) {
    return { kind: "routine", reason: "Move keyboard focus." };
  }
  if (
    ["left", "right", "up", "down", "home", "end", "pageup", "pagedown"].includes(combo) &&
    ["field", "textarea", "search"].includes(target.role)
  ) {
    return { kind: "routine", reason: "Move within an ordinary text field." };
  }
  return unclear("The control doesn’t show what this key will do.");
}

function assessActivation(context: LocalContext): Assessment {
  const name = context.target.name?.trim() ?? "";
  const nearby = contextText(context);
  const generic = GENERIC.test(name);
  const meaning = generic ? `${name}\n${nearby}` : name;
  if (
    PAYMENT.test(meaning) ||
    (generic && MONEY.test(nearby)) ||
    GRANT.test(meaning) ||
    (generic && CONSENT.test(nearby))
  ) {
    return { kind: "user-step", reason: "This control appears to make a payment or grant access." };
  }
  if (
    SECURITY.test(name) ||
    ((generic || ["checkbox", "switch", "radio"].includes(context.target.role)) &&
      SECURITY_FLOW.test(`${name}\n${nearby}`))
  ) {
    return { kind: "always-ask", reason: "This changes a security setting." };
  }
  if (DELETE.test(meaning)) {
    return {
      kind: "change",
      effect: "delete",
      reason: "The control or its confirmation mentions deleting.",
    };
  }
  if (UPLOAD.test(meaning)) {
    return { kind: "change", effect: "upload", reason: "The control mentions uploading a file." };
  }
  if (generic && SUBMIT.test(nearby)) {
    return {
      kind: "change",
      effect: "submit",
      reason: "The surrounding dialog mentions sending or saving.",
    };
  }
  if (generic || !name) return unclear("Its label and surroundings don’t say what it does.");
  if (SUBMIT.test(name)) {
    return {
      kind: "change",
      effect: "submit",
      reason: "Its label suggests sending, submitting, or saving.",
    };
  }
  return {
    kind: "routine",
    reason: "No sensitive effect was detected; this is a heuristic, not a guarantee.",
  };
}

function unclear(reason: string): Assessment {
  return { kind: "unclear", reason };
}

function hasControlCharacters(text: string): boolean {
  return Array.from(text).some((char) => {
    const code = char.charCodeAt(0);
    return code < 32 || code === 127 || code === 0x2028 || code === 0x2029;
  });
}
