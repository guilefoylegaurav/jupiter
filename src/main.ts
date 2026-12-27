/**
 * Electron entry. No arguments (or --ui) opens the persistent overlay.
 * With only an app name, prints its main window. With a task, runs the terminal agent.
 *
 * Usage: npm start -- [AppName] [task...]
 * The task needs GOOGLE_GENERATIVE_AI_API_KEY (environment or .env); JUPITER_MODEL is optional;
 * JUPITER_SHOW_RESULTS=1 also prints what the model is told after each action (window text).
 * JUPITER_APPROVAL_MODE=auto never asks; default ask permits routine input. Both leave
 * passwords, payments and access grants to the user. Old KESTREL_* names still work (src/env.ts).
 */

import { existsSync } from "node:fs";

import { app } from "electron";

import { runTask } from "./agent/loop.js";
import { setting } from "./env.js";
import type { AppInfo, WindowInfo } from "./helper/models.js";
import { helperPath } from "./helper/path.js";
import { HelperProcess } from "./helper/process.js";
import { DEFAULT_GEMINI_MODEL, geminiClient } from "./model/gemini.js";
import { renderSnapshot } from "./observation/render.js";
import { startOverlay } from "./overlay/window.js";
import { parsePermissionMode } from "./policy/decide.js";
import { finishRun, newRunState } from "./runner/run-state.js";
import { HelperRunner, type Target } from "./runner/runner.js";
import { printEnd, printEvent, printResultText, terminalAsker } from "./terminal.js";
import { errorText, traceModel, traceRunner } from "./trace/instrument.js";
import { RunTrace } from "./trace/record.js";

const DEFAULT_APP = "Calculator";
const ENV_FILE = ".env";

app.dock?.hide();

void app
  .whenReady()
  .then(async () => {
    if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);
    const args = process.argv.slice(2).filter((arg) => !arg.startsWith("--remote-debugging-"));
    if (args.length === 0 || args[0] === "--ui") await startOverlay();
    else {
      await run();
      app.exit(0);
    }
  })
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    app.exit(1);
  });

async function run(): Promise<void> {
  const [appName = DEFAULT_APP, ...words] = process.argv.slice(2);
  const task = words.join(" ").trim();
  const apiKey = process.env.GOOGLE_GENERATIVE_AI_API_KEY ?? "";
  if (task !== "" && apiKey === "") {
    throw new Error(`Set GOOGLE_GENERATIVE_AI_API_KEY (in the environment or ${ENV_FILE})`);
  }

  const helper = new HelperProcess(helperPath());
  await helper.start();
  try {
    const target = await findApp(helper, appName);
    const window = await findMainWindow(helper, target.pid);
    if (task === "") {
      const started = performance.now();
      console.log(renderSnapshot(await helper.read(target.pid, window.id)));
      console.log(`read took ${(performance.now() - started).toFixed(0)} ms`);
      return;
    }
    await runAgent(helper, { pid: target.pid, window: window.id, app: appName }, task, apiKey);
  } finally {
    await helper.stop();
  }
}

/** Ctrl-C is Stop: nothing more is sent once it is processed. A second Ctrl-C quits. */
async function runAgent(
  helper: HelperProcess,
  target: Target,
  task: string,
  apiKey: string,
): Promise<void> {
  const stop = new AbortController();
  let trace: RunTrace | null = null;
  const onInterrupt = (): void => {
    if (stop.signal.aborted) app.exit(130);
    console.log("\n  ⏹ Stop requested");
    trace?.record({ type: "run.stop" });
    stop.abort();
  };
  process.on("SIGINT", onInterrupt);

  const model = setting("MODEL") ?? DEFAULT_GEMINI_MODEL;
  // Opt-in, because result texts contain window content.
  const showResults = setting("SHOW_RESULTS") === "1";
  console.log(`task: ${task}\napp: ${target.app} · model: ${model}`);
  const started = performance.now();
  const mode = parsePermissionMode(setting("APPROVAL_MODE"));
  const state = newRunState();
  try {
    trace = await RunTrace.open({ model, mode, request: task });
    const record = trace?.record;
    const runner = new HelperRunner({
      helper,
      target,
      ask: terminalAsker(onInterrupt),
      mode,
      run: state,
      ...(record ? { trace: record } : {}),
    });
    const end = await runTask(task, {
      model: traceModel(geminiClient({ apiKey, model }), record),
      runner: traceRunner(runner, record),
      ...(record ? { trace: record } : {}),
      signal: stop.signal,
      onEvent: (event) => {
        trace?.loop(event);
        printEvent(event);
        if (showResults) printResultText(event);
      },
    });
    trace?.end(end);
    printEnd(end, performance.now() - started);
  } catch (error) {
    trace?.record({
      type: "run.error",
      data: { stopped: stop.signal.aborted },
      content: errorText(error),
    });
    throw error;
  } finally {
    for (const note of await finishRun(helper, state)) console.log(note);
    process.off("SIGINT", onInterrupt);
    await trace?.close();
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
