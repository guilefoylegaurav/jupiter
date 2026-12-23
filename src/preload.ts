import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";

import { UI_CHANNELS } from "./ui/channels.js";
import type { CommandReply, Corner, KestrelBridge, UiState } from "./ui/models.js";

/** Bundled into one CJS file: sandboxed preloads cannot load arbitrary local modules. */
const bridge: KestrelBridge = {
  command: (command) => ipcRenderer.invoke(UI_CHANNELS.command, command) as Promise<CommandReply>,
  getState: () => ipcRenderer.invoke(UI_CHANNELS.getState) as Promise<UiState>,
  subscribe(listener) {
    const handler = (_event: IpcRendererEvent, state: UiState): void => {
      listener(state);
    };
    ipcRenderer.on(UI_CHANNELS.state, handler);
    return () => ipcRenderer.removeListener(UI_CHANNELS.state, handler);
  },
  layout: (request) => ipcRenderer.invoke(UI_CHANNELS.layout, request) as Promise<void>,
  drag: (request) => ipcRenderer.invoke(UI_CHANNELS.drag, request) as Promise<void>,
  audio: (chunk) => {
    ipcRenderer.send(UI_CHANNELS.audio, chunk);
  },
  onCorner(listener) {
    const handler = (_event: IpcRendererEvent, corner: Corner): void => {
      listener(corner);
    };
    ipcRenderer.on(UI_CHANNELS.corner, handler);
    return () => ipcRenderer.removeListener(UI_CHANNELS.corner, handler);
  },
  setInteractive: (interactive) =>
    ipcRenderer.invoke(UI_CHANNELS.hitTest, interactive) as Promise<void>,
};

contextBridge.exposeInMainWorld("kestrel", bridge);
