import type { AppInfo } from "../helper/models.js";
import type { HelperProcess } from "../helper/process.js";
import type { Target } from "../runner/models.js";

export class TargetChangedError extends Error {}

/**
 * A refresh of the helper's app identities is required before reading/acting on a selection.
 * Returns the app as the helper reports it now.
 */
export async function validateApplication(
  helper: HelperProcess,
  target: Target,
  signal: AbortSignal,
): Promise<AppInfo> {
  signal.throwIfAborted();
  const apps = await helper.apps();
  signal.throwIfAborted();
  const app = apps.find(
    (candidate) =>
      candidate.pid === target.pid &&
      candidate.name === target.app &&
      (target.appId === undefined || candidate.id === target.appId),
  );
  if (!app) {
    throw new TargetChangedError("The app has closed or changed. Refresh desktop discovery.");
  }
  return app;
}

/** Bind selection to the identity and title the model was actually shown in its inventory. */
export async function validateTarget(
  helper: HelperProcess,
  target: Target & { title: string },
  signal: AbortSignal,
): Promise<void> {
  await validateApplication(helper, target, signal);
  const windows = await helper.windows(target.pid);
  signal.throwIfAborted();
  if (
    !windows.some(
      (window) => window.id === target.window && !window.minimized && window.title === target.title,
    )
  ) {
    throw new TargetChangedError("The window has closed or changed. Refresh desktop discovery.");
  }
}
