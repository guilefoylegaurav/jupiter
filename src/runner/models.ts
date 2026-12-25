export type Target = {
  pid: number;
  window: number;
  app: string;
  appId?: string | null;
};

/**
 * "app" allows detected changes for this run, not protected or unclear actions. "steered" is no
 * answer: the user paused instead, so nothing is sent and nothing is refused.
 */
export type Approval = "yes" | "no" | "app" | "steered";

/** An observed control in plain words: its label and a readable role like "text field". */
export type ApprovalControl = { label: string | null; role: string };

export type ApprovalStep =
  | { kind: "click"; control: ApprovalControl }
  | { kind: "double_click"; control: ApprovalControl }
  | { kind: "right_click"; control: ApprovalControl }
  | { kind: "select"; control: ApprovalControl }
  /** Everything in the field is lost; the request's contents hold what it says now. */
  | { kind: "replace"; text: string; control: ApprovalControl }
  | { kind: "drag"; from: ApprovalControl; to: ApprovalControl }
  /** Exactly the events that would play. */
  | { kind: "timeline"; events: string[] }
  /** Exactly the script that would run. */
  | { kind: "script"; language: string; source: string }
  | { kind: "record" }
  /** Menu bar titles from the top down. */
  | { kind: "menu"; path: string[] }
  /** `text` is exactly what would be typed. */
  | { kind: "type"; text: string; control: ApprovalControl | null }
  /** `key` is the requested combo, like "shift+tab"; presentation names it. */
  | { kind: "key"; key: string; repeat: number; control: ApprovalControl | null };

/** Why the policy asks: a detected change, a protected setting or terminal, or an unknown effect. */
export type ApprovalConcern = "submit" | "delete" | "upload" | "replace" | "security" | "unclear";

/** Text already in the form or message box, which approving would send. */
export type ApprovalContent = {
  label: string | null;
  text: string;
  /** The app exposed only the start of the text. */
  clipped: boolean;
  /** False when any of it was there before: an old draft, or something the user wrote. */
  typedThisRun: boolean;
};

/** What the user is asked to approve, as plain data. Element IDs and secret fields never appear. */
export type ApprovalRequest = {
  step: ApprovalStep;
  app: string;
  window: string;
  concern: ApprovalConcern;
  /** One short sentence from the policy assessment. */
  reason: string;
  /** Up to a few nearby labels that place the control, or what a menu command would act on. */
  where: string[];
  contents: ApprovalContent[];
  /** The answer "app" is refused for this request. */
  oneTimeOnly: boolean;
};

/** Rejects on Stop; the runner still rejects app-wide answers when remembering is forbidden. */
export type AskUser = (request: ApprovalRequest, signal: AbortSignal) => Promise<Approval>;
