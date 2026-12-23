/** Presentation words for structured backend states. Pure; never changes delivered text. */
import type {
  Activity,
  ApprovalContent,
  ApprovalControl,
  ApprovalRequest,
  ApprovalStep,
} from "../ui/models.js";

/** Invisible format and direction characters could disguise displayed text. */
const INVISIBLE = /[\p{Cf}\u2028\u2029]/gu;

/** Makes invisible characters visible, like ⟨U+202E⟩, for display only. */
export function visible(text: string): string {
  return text.replace(INVISIBLE, (char) => {
    const code = char.codePointAt(0) ?? 0;
    return `⟨U+${code.toString(16).toUpperCase().padStart(4, "0")}⟩`;
  });
}

const KEY_NAMES = new Map([
  ["enter", "Return"],
  ["return", "Return"],
  ["tab", "Tab"],
  ["space", "Space"],
  ["escape", "Esc"],
  ["esc", "Esc"],
  ["delete", "Delete"],
  ["backspace", "Delete"],
  ["left", "←"],
  ["right", "→"],
  ["up", "↑"],
  ["down", "↓"],
  ["home", "Home"],
  ["end", "End"],
  ["pageup", "Page Up"],
  ["pagedown", "Page Down"],
  ["shift", "Shift"],
  ["cmd", "Command"],
  ["command", "Command"],
  ["ctrl", "Control"],
  ["control", "Control"],
  ["alt", "Option"],
  ["option", "Option"],
  ["opt", "Option"],
  ["fn", "Fn"],
]);

/** "shift+tab" → "Shift-Tab", "enter" → "Return", "cmd+s" → "Command-S". */
export function keyName(combo: string): string {
  return combo
    .trim()
    .toLowerCase()
    .split("+")
    .map((part) => KEY_NAMES.get(part) ?? part.charAt(0).toUpperCase() + part.slice(1))
    .join("-");
}

function quoted(label: string): string {
  return `“${visible(label)}”`;
}

export function activityText(activity: Activity): string {
  switch (activity.kind) {
    case "looking":
      return "Looking at your open apps";
    case "opening":
      return `Opening ${visible(activity.app)}`;
    case "switching":
      return `Switching to ${visible(activity.app)}`;
    case "reading":
      return "Reading";
    case "thinking":
      return "Thinking…";
    case "clicking":
      return activity.control === null ? "Clicking" : `Clicking ${quoted(activity.control)}`;
    case "right-clicking":
      return activity.control === null
        ? "Right-clicking"
        : `Right-clicking ${quoted(activity.control)}`;
    case "scrolling":
      return "Scrolling";
    case "reading-menus":
      return "Looking through the menus";
    case "menu":
      return `Choosing ${quoted(activity.item)}`;
    case "typing":
      return activity.field === null ? "Typing" : `Typing in ${quoted(activity.field)}`;
    case "key":
      return keyActivity(activity.key);
    case "continuing":
      return activity.allowed ? "Continuing…" : "Skipped that step";
    case "stopping":
      return "Stopping…";
  }
}

function keyActivity(combo: string): string {
  const key = combo.trim().toLowerCase();
  if (key === "tab") return "Moving to the next field";
  if (key === "shift+tab") return "Moving to the previous field";
  return `Pressing ${keyName(key)}`;
}

/** Activities that already name their app, so the pill does not repeat it. */
export function namesItsApp(activity: Activity): boolean {
  return ["looking", "opening", "switching"].includes(activity.kind);
}

const TEXT_ROLES = new Set(["text field", "text area", "search field", "password field"]);

/** `“Save”`, or `this button` when the control has no label. */
function controlName(control: ApprovalControl): string {
  return control.label === null ? `this ${control.role}` : quoted(control.label);
}

/** A question built from the step, like `Click “Save”?` or `Press Return in “Message”?`. */
export function approvalHeading(step: ApprovalStep): string {
  if (step.kind === "click") return `Click ${controlName(step.control)}?`;
  if (step.kind === "double_click") return `Double-click ${controlName(step.control)}?`;
  if (step.kind === "right_click") return `Right-click ${controlName(step.control)}?`;
  if (step.kind === "menu") return `Choose ${quoted(step.path.join(" › "))}?`;
  if (step.kind === "type") {
    return step.control ? `Type into ${controlName(step.control)}?` : "Type this text?";
  }
  const times = step.repeat > 1 ? ` ${String(step.repeat)} times` : "";
  const where = step.control
    ? ` ${TEXT_ROLES.has(step.control.role) ? "in" : "on"} ${controlName(step.control)}`
    : "";
  return `Press ${keyName(step.key)}${times}${where}?`;
}

/** A warning about text the user might not expect to send; null when there is none. */
export function contentNote(content: ApprovalContent): string | null {
  const notes = [
    content.typedThisRun ? "" : "Kestrel didn’t type all of this in this run. Check it first.",
    content.clipped ? "The app shows Kestrel only the start of this text." : "",
  ].filter(Boolean);
  return notes.length > 0 ? notes.join(" ") : null;
}

/** The concern; the policy's reason is added only where it says something the concern does not. */
export function concernText(request: ApprovalRequest): string {
  switch (request.concern) {
    case "submit":
      return "Looks like this sends, submits, or saves something.";
    case "delete":
      return "Looks like this deletes something.";
    case "upload":
      return "Looks like this uploads a file.";
    case "security":
      return `${request.reason} This always needs your approval.`;
    case "unclear":
      return `Kestrel can’t tell what this does. ${request.reason}`;
  }
}
