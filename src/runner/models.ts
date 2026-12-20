export type Target = {
  pid: number;
  window: number;
  app: string;
  appId?: string | null;
};

/** "app" allows detected changes for this run, not protected or unclear actions. */
export type Approval = "yes" | "no" | "app";

/** Rejects on Stop; the runner still rejects app-wide answers when remembering is forbidden. */
export type AskUser = (
  question: string,
  signal: AbortSignal,
  options: { canAllowApp: boolean },
) => Promise<Approval>;
