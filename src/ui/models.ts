/** Data crossing the isolated renderer boundary. No Electron or provider imports. */
import type { Answer, Question } from "../agent/models.js";
import type { ApprovalRequest } from "../runner/models.js";

export type { Answer, Question } from "../agent/models.js";

export type {
  ApprovalContent,
  ApprovalControl,
  ApprovalRequest,
  ApprovalStep,
} from "../runner/models.js";

/** What a run is doing now. The backend picks the state; the renderer picks the words. */
export type Activity =
  | { kind: "looking" }
  | { kind: "opening"; app: string }
  | { kind: "switching"; app: string }
  | { kind: "reading" }
  | { kind: "thinking" }
  | { kind: "clicking"; control: string | null }
  | { kind: "right-clicking"; control: string | null }
  | { kind: "hovering"; control: string | null }
  | { kind: "selecting"; control: string | null }
  | { kind: "dragging" }
  /** A timeline of keys and pointer events. */
  | { kind: "playing" }
  | { kind: "moving-window" }
  /** Taking a picture of the window. */
  | { kind: "seeing" }
  /** For the window to change or show something. */
  | { kind: "waiting" }
  | { kind: "scripting" }
  | { kind: "scrolling" }
  | { kind: "reading-menus" }
  /** The chosen item's title, like "Zoom In". */
  | { kind: "menu"; item: string }
  /** The field's label only, never the typed text. */
  | { kind: "typing"; field: string | null }
  /** The raw combo, like "shift+tab". */
  | { kind: "key"; key: string }
  /** Right after the user answered an approval. */
  | { kind: "continuing"; allowed: boolean }
  | { kind: "stopping" };

export type UiTarget = {
  pid: number;
  window: number;
  app: string;
  title: string;
};

export type ApprovalChoice = "yes" | "no" | "app";
export type ResultOutcome = "success" | "partial" | "failed" | "stopped" | "uncertain";

type RunView = { runId: string };

/** A spoken reply in progress, heard without the wake word. `ended` once it is being acted on. */
export type Heard = { transcript: string; ended: boolean };

export type UiView =
  | { kind: "rest" }
  /** `draft` is only the starting text, for a spoken request that could not be sent. */
  | { kind: "input"; draft: string }
  /** `ended` once the user has paused and the request is on its way. */
  | { kind: "listening"; transcript: string; ended: boolean }
  | (RunView & {
      kind: "acting";
      target: UiTarget | null;
      activity: Activity;
      /** False while stopping and while the closing summary is written. */
      canPause: boolean;
    })
  /**
   * `ready` once nothing is running; only then may Jupiter take the keyboard. `spoken` when
   * the user's speech paused it, so saying nothing more carries on.
   */
  | (RunView & {
      kind: "paused";
      ready: boolean;
      request: string;
      spoken: boolean;
      heard: Heard | null;
    })
  /** The agent waits for an answer; nothing runs meanwhile, so Jupiter may take the keyboard. */
  | (RunView & {
      kind: "question";
      questionId: string;
      question: Question;
      request: string;
      heard: Heard | null;
    })
  /** The request names the app and window being approved; there is no second target here. */
  | (RunView & {
      kind: "approval";
      approvalId: string;
      request: ApprovalRequest;
      heard: Heard | null;
    })
  | {
      kind: "result";
      /** The run it reports; dismissing names it, so a late dismissal hides nothing newer. */
      runId: string;
      outcome: ResultOutcome;
      message: string;
      target: UiTarget | null;
    };

export type UiState = {
  revision: number;
  view: UiView;
  preparingContext: boolean;
  desktopReady: boolean;
  /** A "notice" is not about desktop setup, so retrying setup does not help. */
  issue: { kind: "permission" | "error" | "notice"; message: string } | null;
  /** "on" is the renderer's instruction to capture; leaving it stops the microphone. */
  microphone: "off" | "starting" | "on";
  /** Why the microphone is off, kept until restart; set and cleared only with `microphone`. */
  microphoneIssue: string | null;
  /** Why voice just did not work, shown briefly; typed commands are unaffected. */
  voiceIssue: string | null;
  modelConfigured: boolean;
  /** Latest reported input count, not a sum or a percentage. */
  inputTokens: number | null;
};

export type UiCommand =
  | { type: "open" | "collapse" | "retry-access" }
  /** Internal renderer-failure shutdown; no user-facing Quit control. */
  | { type: "quit" }
  | { type: "request-access" }
  /** The renderer could not open the microphone, or lost it. */
  | { type: "microphone-failed" }
  | { type: "submit"; text: string }
  | { type: "stop" | "pause"; runId: string }
  /** Goes to rest only while that run's result still shows; otherwise does nothing. */
  | { type: "dismiss"; runId: string }
  /** Null carries on with the same task. */
  | { type: "steer"; runId: string; text: string | null }
  | { type: "approve"; runId: string; approvalId: string; choice: ApprovalChoice }
  | { type: "answer"; runId: string; questionId: string; answer: Answer };

export type CommandReply = { ok: true } | { ok: false; message: string };
/** "review" is an approval with text to read, such as a script. */
export const SURFACE_SIZES = [
  "compact",
  "acting",
  "input",
  "expanded",
  "review",
  "result",
] as const;
export type SurfaceSize = (typeof SURFACE_SIZES)[number];
export type LayoutRequest = {
  size: SurfaceSize;
  stage: "prepare" | "settled";
  transition: number;
};

/** The window corner that holds the bubble; panels grow away from it. */
export type Corner = { x: "left" | "right"; y: "top" | "bottom" };

/** Main reads the cursor itself. `surface` is the visible size to keep on screen. */
export type DragRequest =
  { stage: "start"; surface: { width: number; height: number } } | { stage: "move" | "end" };

export type JupiterBridge = {
  command(command: UiCommand): Promise<CommandReply>;
  getState(): Promise<UiState>;
  subscribe(listener: (state: UiState) => void): () => void;
  layout(request: LayoutRequest): Promise<void>;
  drag(request: DragRequest): Promise<void>;
  /** One chunk of microphone audio, at the rate and size in voice/models.ts. */
  audio(chunk: Float32Array): void;
  onCorner(listener: (corner: Corner) => void): () => void;
  setInteractive(interactive: boolean): Promise<void>;
};
