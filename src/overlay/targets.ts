import type { HelperProcess } from "../helper/process.js";
import type { UiTarget } from "../ui/models.js";

export async function validateTarget(
  helper: HelperProcess,
  target: UiTarget,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const apps = await helper.apps();
  if (!apps.some((app) => app.pid === target.pid && app.name === target.app)) {
    throw new Error(
      "The captured app has closed or changed. Return to your app and reopen Kestrel.",
    );
  }
  signal.throwIfAborted();
  const windows = await helper.windows(target.pid);
  if (
    !windows.some(
      (window) => window.id === target.window && !window.minimized && window.title === target.title,
    )
  ) {
    throw new Error(
      "The captured window has closed or changed. Return to your app and reopen Kestrel.",
    );
  }
  signal.throwIfAborted();
}
