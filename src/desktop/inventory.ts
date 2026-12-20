import { HelperError } from "../helper/models.js";
import type { HelperProcess } from "../helper/process.js";
import type { Inventory } from "./models.js";

/** Metadata only. Never read screen contents while enumerating unrelated windows. */
export async function discoverDesktop(
  helper: HelperProcess,
  signal: AbortSignal,
): Promise<Inventory> {
  const inventory: Inventory = { windows: [], unavailable: [] };
  signal.throwIfAborted();
  for (const app of await helper.apps()) {
    signal.throwIfAborted();
    if (app.pid === null || app.pid === process.pid) continue;
    try {
      // The transport supports one request at a time, so do not parallelize this loop.
      for (const window of await helper.windows(app.pid)) {
        signal.throwIfAborted();
        if (window.minimized) continue;
        inventory.windows.push({
          pid: app.pid,
          window: window.id,
          app: app.name,
          appId: app.id,
          title: window.title,
          frontmost: app.frontmost,
        });
      }
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof HelperError) || error.failure.source !== "helper") throw error;
      inventory.unavailable.push({ app: app.name, reason: error.failure.kind });
    }
  }
  signal.throwIfAborted();
  return inventory;
}
