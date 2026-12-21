import { fileURLToPath, pathToFileURL } from "node:url";

import {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  screen,
  systemPreferences,
  type IpcMainInvokeEvent,
} from "electron";

import { DEFAULT_GEMINI_MODEL } from "../model/gemini.js";
import { parsePermissionMode } from "../policy/decide.js";
import { UI_CHANNELS } from "../ui/channels.js";
import type { CommandReply, LayoutRequest, SurfaceSize } from "../ui/models.js";
import { parseCommand, parseLayout } from "../ui/parse.js";
import { OverlaySession } from "./session.js";

const SIZES: Record<SurfaceSize, { width: number; height: number }> = {
  compact: { width: 116, height: 120 },
  acting: { width: 352, height: 128 },
  input: { width: 424, height: 364 },
  expanded: { width: 424, height: 444 },
};
const DESKTOP_MARGIN = 24;
let overlay: BrowserWindow | null = null;

/** One persistent native panel. No model or helper capability is exposed to its renderer. */
export async function startOverlay(): Promise<void> {
  if (overlay) {
    overlay.showInactive();
    return;
  }
  Menu.setApplicationMenu(null);
  const workArea = screen.getPrimaryDisplay().workArea;
  const size = SIZES.compact;
  const window = new BrowserWindow({
    ...size,
    x: workArea.x + workArea.width - size.width - DESKTOP_MARGIN,
    y: workArea.y + workArea.height - size.height - DESKTOP_MARGIN,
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
    title: "Kestrel",
    webPreferences: {
      preload: fileURLToPath(new URL("../preload.cjs", import.meta.url)),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      partition: "kestrel-overlay",
    },
  });
  overlay = window;
  window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  window.setIgnoreMouseEvents(true, { forward: true });

  const rendererPath = fileURLToPath(new URL("../renderer/index.html", import.meta.url));
  const rendererURL = pathToFileURL(rendererPath).href;
  const session = new OverlaySession({
    helperPath: process.env.KESTREL_HELPER,
    apiKey: process.env.GOOGLE_GENERATIVE_AI_API_KEY ?? "",
    model: process.env.KESTREL_MODEL ?? DEFAULT_GEMINI_MODEL,
    mode: parsePermissionMode(process.env.KESTREL_APPROVAL_MODE),
    onChange: (state) => {
      if (!window.isDestroyed()) {
        if (state.view.kind !== "input") releaseKeyboard(window);
        window.webContents.send(UI_CHANNELS.state, state);
      }
    },
  });
  protectRenderer(window);
  registerBridge(window, session, rendererURL);
  registerLifecycle(window, session);
  await window.loadFile(rendererPath);
  window.showInactive();
}

/**
 * Only the composer may hold the keyboard. A panel takes key status without deactivating the
 * app in front; the helper then treats that app as focused, skips its own focus step, and the
 * app drops every pointer click while the helper still reports it as sent.
 */
function releaseKeyboard(window: BrowserWindow): void {
  if (!window.isFocusable()) return;
  window.blur();
  window.setFocusable(false);
}

function protectRenderer(window: BrowserWindow): void {
  const contents = window.webContents;
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-navigate", (event) => {
    event.preventDefault();
  });
  contents.on("will-redirect", (event) => {
    event.preventDefault();
  });
  contents.session.setPermissionRequestHandler((_contents, _permission, callback) => {
    callback(false);
  });
  contents.session.setPermissionCheckHandler(() => false);
  contents.session.on("will-download", (event) => {
    event.preventDefault();
  });
  contents.on("before-input-event", (event, input) => {
    if (input.key === "F5" || ((input.meta || input.control) && input.key.toLowerCase() === "r")) {
      event.preventDefault();
    }
  });
}

function registerBridge(window: BrowserWindow, session: OverlaySession, rendererURL: string): void {
  let latestTransition = -1;
  let requestedSize: SurfaceSize = "compact";
  const trusted = (event: IpcMainInvokeEvent): void => {
    if (
      event.sender !== window.webContents ||
      event.senderFrame !== window.webContents.mainFrame ||
      event.senderFrame.url !== rendererURL
    ) {
      throw new Error("Untrusted UI request.");
    }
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
          if (view === "acting" || view === "approval") {
            throw new Error("Stop the current run and wait for it to finish first.");
          }
          window.blur();
          window.setFocusable(false);
        }
        try {
          await session.command(command);
        } finally {
          // Capture settles before Kestrel may take keyboard focus. A cancelled open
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
  ipcMain.handle(UI_CHANNELS.hitTest, (event, interactive: unknown) => {
    trusted(event);
    if (typeof interactive !== "boolean") throw new Error("Invalid hit-test request.");
    window.setIgnoreMouseEvents(!interactive, { forward: true });
  });
  ipcMain.handle(UI_CHANNELS.layout, (event, input: unknown) => {
    trusted(event);
    const request = parseLayout(input);
    if (request.stage === "prepare") {
      if (request.transition < latestTransition) return;
      latestTransition = request.transition;
      requestedSize = request.size;
    } else if (request.transition !== latestTransition || request.size !== requestedSize) return;
    resizeSurface(window, request);
  });
}

function resizeSurface(window: BrowserWindow, request: LayoutRequest): void {
  const bounds = window.getBounds();
  const target = SIZES[request.size];
  const width = request.stage === "prepare" ? Math.max(bounds.width, target.width) : target.width;
  const height =
    request.stage === "prepare" ? Math.max(bounds.height, target.height) : target.height;
  const workArea = screen.getDisplayMatching(bounds).workArea;
  const next = {
    width: Math.min(width, workArea.width),
    height: Math.min(height, workArea.height),
    x: bounds.x + bounds.width - width,
    y: bounds.y + bounds.height - height,
  };
  next.x = Math.max(workArea.x, Math.min(next.x, workArea.x + workArea.width - next.width));
  next.y = Math.max(workArea.y, Math.min(next.y, workArea.y + workArea.height - next.height));
  window.setBounds(next);
}

function registerLifecycle(window: BrowserWindow, session: OverlaySession): void {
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
    if (!window.isDestroyed()) {
      const view = session.snapshot.view.kind;
      resizeSurface(window, {
        size:
          view === "rest"
            ? "compact"
            : view === "acting"
              ? "acting"
              : view === "input"
                ? "input"
                : "expanded",
        stage: "settled",
        transition: 0,
      });
    }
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
