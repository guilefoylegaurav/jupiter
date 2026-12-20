/** Data crossing the isolated renderer boundary. No Electron or provider imports. */

export type UiTarget = {
  pid: number;
  window: number;
  app: string;
  title: string;
};

export type ApprovalChoice = "yes" | "no" | "app";
export type ResultOutcome = "success" | "partial" | "failed" | "stopped" | "uncertain";

type RunView = { runId: string };

export type UiView =
  | { kind: "rest" }
  | { kind: "input" }
  | (RunView & { kind: "acting"; target: UiTarget | null; label: string; stopping: boolean })
  | (RunView & {
      kind: "approval";
      target: UiTarget;
      approvalId: string;
      question: string;
      canAllowApp: boolean;
    })
  | {
      kind: "result";
      outcome: ResultOutcome;
      message: string;
      target: UiTarget | null;
    };

export type UiState = {
  revision: number;
  view: UiView;
  preparingContext: boolean;
  desktopReady: boolean;
  issue: { kind: "permission" | "error"; message: string } | null;
  modelConfigured: boolean;
  /** Latest reported input count, not a sum or a percentage. */
  inputTokens: number | null;
};

export type UiCommand =
  | { type: "open" | "collapse" | "retry-access" | "new-run" }
  /** Internal renderer-failure shutdown; no user-facing Quit control. */
  | { type: "quit" }
  | { type: "request-access" }
  | { type: "submit"; text: string }
  | { type: "stop"; runId: string }
  | { type: "approve"; runId: string; approvalId: string; choice: ApprovalChoice };

export type CommandReply = { ok: true } | { ok: false; message: string };
export type SurfaceSize = "compact" | "acting" | "input" | "expanded";
export type LayoutRequest = {
  size: SurfaceSize;
  stage: "prepare" | "settled";
  transition: number;
};

export type KestrelBridge = {
  command(command: UiCommand): Promise<CommandReply>;
  getState(): Promise<UiState>;
  subscribe(listener: (state: UiState) => void): () => void;
  layout(request: LayoutRequest): Promise<void>;
  setInteractive(interactive: boolean): Promise<void>;
};
