import { fileURLToPath, pathToFileURL } from "node:url";

import {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  screen,
  systemPreferences,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
} from "electron";

import { setting } from "../env.js";
import { DEFAULT_GEMINI_MODEL } from "../model/gemini.js";
import { parsePermissionMode } from "../policy/decide.js";
import { UI_CHANNELS } from "../ui/channels.js";
import type { CommandReply } from "../ui/models.js";
import { parseAudio, parseCommand, parseDrag, parseLayout } from "../ui/parse.js";
import { OverlayPlacement } from "./placement.js";
import { OverlaySession } from "./session.js";

let overlay: BrowserWindow | null = null;

/** One persistent native panel. No model or helper capability is exposed to its renderer. */
export async function startOverlay(): Promise<void> {
  if (overlay) {
    overlay.showInactive();
    return;
  }
  Menu.setApplicationMenu(null);
  const window = new BrowserWindow({
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    hasShadow: false,
    alwaysOnTop: true,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    focusable: false,
    acceptFirstMouse: true,
    type: "panel",
    title: "Jupiter",
    webPreferences: {
      preload: fileURLToPath(new URL("../preload.cjs", import.meta.url)),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      partition: "jupiter-overlay",
    },
  });
  overlay = window;
  const placement = new OverlayPlacement(window, (corner) => {
    window.webContents.send(UI_CHANNELS.corner, corner);
  });
  window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  window.setIgnoreMouseEvents(true, { forward: true });

  const rendererPath = fileURLToPath(new URL("../renderer/index.html", import.meta.url));
  const rendererURL = pathToFileURL(rendererPath).href;
  const session = new OverlaySession({
    apiKey: process.env.GOOGLE_GENERATIVE_AI_API_KEY ?? "",
    model: setting("MODEL") ?? DEFAULT_GEMINI_MODEL,
    mode: parsePermissionMode(setting("APPROVAL_MODE")),
    allowMicrophone: () => systemPreferences.askForMediaAccess("microphone"),
    onChange: (state) => {
      if (!window.isDestroyed()) {
        const { view } = state;
        // With the microphone on these are answered by voice and show no text box.
        const typed = state.microphone !== "on";
        if (typed && ((view.kind === "paused" && view.ready) || view.kind === "question"))
          takeKeyboard(window);
        else if (view.kind !== "input") releaseKeyboard(window);
        // A box opened by a spoken request accepts a click but does not take the keyboard.
        else if (!state.preparingContext) window.setFocusable(true);
        window.webContents.send(UI_CHANNELS.state, state);
      }
    },
  });
  protectRenderer(window, rendererURL, () => session.snapshot.microphone === "on");
  registerBridge(window, session, placement, rendererURL);
  registerLifecycle(window, session, placement);
  await window.loadFile(rendererPath);
  window.showInactive();
  // Audio comes from the page, so listening starts once it has loaded. A failure is shown, not thrown.
  await session.startMicrophone();
}

/** Once, when a pause is reached; later updates must not pull focus back from the user. */
function takeKeyboard(window: BrowserWindow): void {
  if (window.isFocusable()) return;
  window.setFocusable(true);
  window.focus();
}

/**
 * Only the composer, a paused run's box and a question may hold the keyboard. A panel takes key status
 * without deactivating the app in front; the helper then treats that app as focused, skips its
 * own focus step, and the app drops every pointer click while the helper still reports it as sent.
 */
function releaseKeyboard(window: BrowserWindow): void {
  if (!window.isFocusable()) return;
  window.blur();
  window.setFocusable(false);
}

/** The page may open the microphone, and nothing else, only while the session has it on. */
function protectRenderer(
  window: BrowserWindow,
  rendererURL: string,
  microphoneOn: () => boolean,
): void {
  const contents = window.webContents;
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-navigate", (event) => {
    event.preventDefault();
  });
  contents.on("will-redirect", (event) => {
    event.preventDefault();
  });
  contents.session.setPermissionRequestHandler((sender, permission, callback, details) => {
    const types = "mediaTypes" in details ? details.mediaTypes : undefined;
    callback(
      microphoneOn() &&
        permission === "media" &&
        types?.length === 1 &&
        types[0] === "audio" &&
        sender === contents &&
        details.isMainFrame &&
        details.requestingUrl === rendererURL,
    );
  });
  contents.session.setPermissionCheckHandler(
    (sender, permission, _origin, details) =>
      microphoneOn() &&
      permission === "media" &&
      details.mediaType === "audio" &&
      sender === contents &&
      details.isMainFrame &&
      details.requestingUrl === rendererURL,
  );
  contents.session.on("will-download", (event) => {
    event.preventDefault();
  });
  contents.on("before-input-event", (event, input) => {
    if (input.key === "F5" || ((input.meta || input.control) && input.key.toLowerCase() === "r")) {
      event.preventDefault();
    }
  });
}

function registerBridge(
  window: BrowserWindow,
  session: OverlaySession,
  placement: OverlayPlacement,
  rendererURL: string,
): void {
  const isTrusted = (event: IpcMainInvokeEvent | IpcMainEvent): boolean =>
    event.sender === window.webContents &&
    event.senderFrame === window.webContents.mainFrame &&
    event.senderFrame.url === rendererURL;
  const trusted = (event: IpcMainInvokeEvent): void => {
    if (!isTrusted(event)) throw new Error("Untrusted UI request.");
  };
  ipcMain.handle(UI_CHANNELS.getState, (event) => {
    trusted(event);
    return session.snapshot;
  });
  ipcMain.handle(UI_CHANNELS.command, async (event, input: unknown): Promise<CommandReply> => {
    trusted(event);
    try {
      const command = parseCommand(input);
      if (command.type === "quit") app.quit();
      else if (command.type === "request-access") {
        if (
          session.snapshot.view.kind !== "input" ||
          session.snapshot.issue?.kind !== "permission"
        ) {
          throw new Error("No app-control permission request is pending.");
        }
        // Explicit user gesture only. This requests OS consent; it does not grant access
        // or prove the child helper is authorized. Retry checks the actual helper.
        session.permissionRequested(systemPreferences.isTrustedAccessibilityClient(true));
      } else {
        const opening =
          command.type === "open" || command.type === "new-run" || command.type === "retry-access";
        if (opening) {
          const view = session.snapshot.view.kind;
          if (
            view === "acting" ||
            view === "approval" ||
            view === "paused" ||
            view === "question"
          ) {
            throw new Error("Stop the current run and wait for it to finish first.");
          }
          window.blur();
          window.setFocusable(false);
        }
        try {
          await session.command(command);
        } finally {
          // Capture settles before Jupiter may take keyboard focus. A cancelled open
          // must not bring the panel back or steal focus when its probe finishes.
          if (
            opening &&
            session.snapshot.view.kind === "input" &&
            !session.snapshot.preparingContext
          ) {
            window.setFocusable(true);
            window.focus();
          }
        }
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : "The request failed." };
    }
  });
  ipcMain.on(UI_CHANNELS.audio, (event, input: unknown) => {
    const chunk = isTrusted(event) ? parseAudio(input) : null;
    if (chunk) session.audio(chunk);
  });
  ipcMain.handle(UI_CHANNELS.hitTest, (event, interactive: unknown) => {
    trusted(event);
    if (typeof interactive !== "boolean") throw new Error("Invalid hit-test request.");
    window.setIgnoreMouseEvents(!interactive, { forward: true });
  });
  ipcMain.handle(UI_CHANNELS.layout, (event, input: unknown) => {
    trusted(event);
    placement.layout(parseLayout(input));
  });
  ipcMain.handle(UI_CHANNELS.drag, (event, input: unknown) => {
    trusted(event);
    placement.dragSurface(parseDrag(input));
  });
}

function registerLifecycle(
  window: BrowserWindow,
  session: OverlaySession,
  placement: OverlayPlacement,
): void {
  let quitting = false;
  let cleaned = false;
  app.on("before-quit", (event) => {
    if (cleaned) return;
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    void session.close().then(
      () => {
        cleaned = true;
        app.quit();
      },
      (error: unknown) => {
        console.error(
          "Overlay shutdown failed:",
          error instanceof Error ? error.message : "unknown",
        );
        app.exit(1);
      },
    );
  });
  window.on("close", (event) => {
    if (cleaned) return;
    event.preventDefault();
    app.quit();
  });
  window.on("closed", () => {
    overlay = null;
    for (const channel of Object.values(UI_CHANNELS)) ipcMain.removeHandler(channel);
    ipcMain.removeAllListeners(UI_CHANNELS.audio);
    screen.off("display-removed", clamp);
    screen.off("display-metrics-changed", clamp);
  });
  window.webContents.on("render-process-gone", () => {
    app.quit();
  });
  window.on("unresponsive", () => {
    app.quit();
  });
  const clamp = (): void => {
    if (!window.isDestroyed()) placement.displayChanged();
  };
  screen.on("display-removed", clamp);
  screen.on("display-metrics-changed", clamp);
  process.once("SIGINT", () => {
    app.quit();
  });
  process.once("SIGTERM", () => {
    app.quit();
  });
}
