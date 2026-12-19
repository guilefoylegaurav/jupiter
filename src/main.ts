/**
 * Electron entry. The only module that imports "electron"; no window yet.
 * Reads one app's main window through the helper and prints it.
 *
 * Usage: KESTREL_HELPER=/path/to/hush-helper npm start -- [AppName]
 */

import { app } from "electron";

import type { AppInfo, WindowInfo } from "./helper/models.js";
import { HelperProcess } from "./helper/process.js";
import { renderSnapshot } from "./observation/render.js";

const DEFAULT_APP = "Calculator";

app.dock?.hide();

void app
  .whenReady()
  .then(run)
  .then(
    () => {
      app.exit(0);
    },
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      app.exit(1);
    },
  );

async function run(): Promise<void> {
  const binary = process.env.KESTREL_HELPER;
  if (!binary) throw new Error("Set KESTREL_HELPER to the hush-helper binary path");
  const appName = process.argv[2] ?? DEFAULT_APP;

  const helper = new HelperProcess(binary);
  await helper.start();
  try {
    const target = await findApp(helper, appName);
    const window = await findMainWindow(helper, target.pid);
    const started = performance.now();
    const snapshot = await helper.read(target.pid, window.id);
    console.log(renderSnapshot(snapshot));
    console.log(`read took ${(performance.now() - started).toFixed(0)} ms`);
  } finally {
    await helper.stop();
  }
}

/** Exactly one running process with this exact name, or an error. */
async function findApp(helper: HelperProcess, name: string): Promise<AppInfo & { pid: number }> {
  const matches = (await helper.apps(name)).filter(
    (candidate): candidate is AppInfo & { pid: number } =>
      candidate.pid !== null && candidate.name === name,
  );
  const [only, ...rest] = matches;
  if (!only) throw new Error(`${name} is not running`);
  if (rest.length > 0) throw new Error(`${String(matches.length)} running processes named ${name}`);
  return only;
}

/** The app's one main, non-minimized window; never guessed from size or focus. */
async function findMainWindow(helper: HelperProcess, pid: number): Promise<WindowInfo> {
  const windows = await helper.windows(pid);
  const [only, ...rest] = windows.filter((window) => window.main && !window.minimized);
  if (!only) throw new Error(`no main window among ${String(windows.length)} windows`);
  if (rest.length > 0) throw new Error("more than one main window");
  return only;
}
