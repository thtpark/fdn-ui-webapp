import { contextBridge, ipcRenderer } from "electron";

export interface FoundationDesktopBridge {
  isElectron: true;
  platform: string;
  pickFile(options?: {
    title?: string;
    filters?: Array<{ name: string; extensions: string[] }>;
  }): Promise<string | null>;
  saveFile(options?: {
    title?: string;
    defaultPath?: string;
    contentBase64?: string;
  }): Promise<string | null>;
  onMenuAction(
    callback: (event: { action: string; payload?: Record<string, unknown> }) => void,
  ): () => void;
}

const bridge: FoundationDesktopBridge = {
  isElectron: true,
  platform: process.platform,
  pickFile: (options) => ipcRenderer.invoke("foundation:pick-file", options),
  saveFile: (options) => ipcRenderer.invoke("foundation:save-file", options),
  onMenuAction: (callback) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      data: { action: string; payload?: Record<string, unknown> },
    ) => {
      callback(data);
    };
    ipcRenderer.on("foundation:menu-action", handler);
    return () => ipcRenderer.removeListener("foundation:menu-action", handler);
  },
};

contextBridge.exposeInMainWorld("foundationDesktop", bridge);
