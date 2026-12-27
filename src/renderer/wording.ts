/** Presentation words for structured backend states. Pure; never changes delivered text. */
import type {
  Activity,
  ApprovalContent,
  ApprovalControl,
  ApprovalRequest,
  ApprovalStep,
  UiState,
} from "../ui/models.js";

/** Whether "Hey Jupiter" works now; there is no microphone control, so this is the only sign. */
export function voiceStatus(state: UiState): string {
  if (state.microphone === "on") return "Say “Hey Jupiter” and your request";
  if (state.microphone === "starting") return "Voice starting…";
  return state.microphoneIssue ? `Voice unavailable — ${state.microphoneIssue}` : "Voice off";
}

/**
 * Invisible format, direction and control characters could disguise displayed text: a lone
 * carriage return ends an AppleScript comment without showing a new line.
 */
const INVISIBLE = /(?![\n\t]|\r\n)[\p{Cf}\p{Cc}\u2028\u2029]/gu;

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
    case "hovering":
      return activity.control === null ? "Pointing" : `Pointing at ${quoted(activity.control)}`;
    case "selecting":
      return activity.control === null ? "Selecting" : `Selecting ${quoted(activity.control)}`;
    case "dragging":
      return "Dragging";
    case "playing":
      return "Playing keys and pointer input";
    case "moving-window":
      return "Moving the window";
    case "seeing":
      return "Taking a picture";
    case "waiting":
      return "Waiting for the window";
    case "scripting":
      return "Running a script";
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

const SCRIPT_NAMES = new Map([
  ["applescript", "AppleScript"],
  ["javascript", "JavaScript"],
]);

/** A question built from the step, like `Click “Save”?` or `Press Return in “Message”?`. */
export function approvalHeading(step: ApprovalStep): string {
  switch (step.kind) {
    case "click":
      return `Click ${controlName(step.control)}?`;
    case "double_click":
      return `Double-click ${controlName(step.control)}?`;
    case "right_click":
      return `Right-click ${controlName(step.control)}?`;
    case "select":
      return `Select ${controlName(step.control)}?`;
    case "replace":
      return `Replace the text in ${controlName(step.control)}?`;
    case "drag":
      return `Drag from ${controlName(step.from)} to ${controlName(step.to)}?`;
    case "timeline":
      return "Play these keys and pointer events?";
    case "script":
      return `Run this ${SCRIPT_NAMES.get(step.language) ?? `${visible(step.language)} script`}?`;
    case "record":
      return "Record a video of this window?";
    case "menu":
      return `Choose ${quoted(step.path.join(" › "))}?`;
    case "type":
      return step.control ? `Type into ${controlName(step.control)}?` : "Type this text?";
    case "key":
      return keyHeading(step);
  }
}

function keyHeading(step: Extract<ApprovalStep, { kind: "key" }>): string {
  const times = step.repeat > 1 ? ` ${String(step.repeat)} times` : "";
  const where = step.control
    ? ` ${TEXT_ROLES.has(step.control.role) ? "in" : "on"} ${controlName(step.control)}`
    : "";
  return `Press ${keyName(step.key)}${times}${where}?`;
}

/** How much there is to read, so a long script or timeline cannot look complete too early. */
export function lengthNote(step: ApprovalStep): string | null {
  if (step.kind === "script") return counted(step.source.split("\n").length, "line");
  if (step.kind === "timeline") {
    return `${counted(step.events.length, "event")}, each starting with its time in milliseconds`;
  }
  return null;
}

function counted(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? "" : "s"}`;
}

/** A warning about text the user might not expect to send or lose; null when there is none. */
export function contentNote(content: ApprovalContent, step: ApprovalStep): string | null {
  const [origin, clipped] =
    step.kind === "replace"
      ? [
          "Jupiter didn’t type all of this in this run.",
          "The app shows Jupiter only the start of this text, but all of it will be lost.",
        ]
      : [
          "Jupiter didn’t type all of this in this run. Check it first.",
          "The app shows Jupiter only the start of this text.",
        ];
  const notes = [content.typedThisRun ? "" : origin, content.clipped ? clipped : ""].filter(
    Boolean,
  );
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
    case "replace":
      return "The text there now will be lost.";
    case "security":
      return `${request.reason} This always needs your approval.`;
    case "unclear":
      return `Jupiter can’t tell what this does. ${request.reason}`;
  }
}
