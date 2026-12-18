import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, dialog, ipcMain, Menu, shell, type MenuItemConstructorOptions } from "electron";
import { FoundationLocalServer } from "../server/appServer.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let mainWindow: BrowserWindow | null = null;
let localServer: FoundationLocalServer | null = null;

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]")
    );
  } catch {
    return false;
  }
}

function resolveAssetPath(candidates: string[]): string | undefined {
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return undefined;
}

function sendMenuAction(action: string, payload?: Record<string, unknown>): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("foundation:menu-action", { action, payload });
  }
}

function buildAppMenu(): void {
  const isMac = process.platform === "darwin";
  const template: MenuItemConstructorOptions[] = [
    ...(isMac ? [{ role: "appMenu" as const }] : []),
    {
      label: "File",
      submenu: [
        {
          label: "New Chat...",
          accelerator: "CmdOrCtrl+Shift+K",
          click: () => sendMenuAction("new_chat"),
        },
        {
          label: "Open Messages...",
          accelerator: "CmdOrCtrl+Shift+M",
          click: () => sendMenuAction("navigate", { section: "messages" }),
        },
        {
          label: "New Task...",
          accelerator: "CmdOrCtrl+Shift+T",
          click: () => sendMenuAction("new_task"),
        },
        { type: "separator" },
        isMac ? { role: "close" } : { role: "quit", label: "Quit Foundation" },
      ],
    },
    { role: "editMenu" },
    {
      label: "Go",
      submenu: [
        { label: "Back", accelerator: "CmdOrCtrl+[", click: () => sendMenuAction("go_back") },
        { type: "separator" },
        { label: "AI Assistant", accelerator: "CmdOrCtrl+0", click: () => sendMenuAction("navigate", { section: "chat" }) },
        { label: "Tasks", accelerator: "CmdOrCtrl+1", click: () => sendMenuAction("navigate", { section: "tasks" }) },
        { label: "Messages", accelerator: "CmdOrCtrl+2", click: () => sendMenuAction("navigate", { section: "messages" }) },
        { label: "Projects", accelerator: "CmdOrCtrl+3", click: () => sendMenuAction("navigate", { section: "projects" }) },
        { label: "Agents", accelerator: "CmdOrCtrl+4", click: () => sendMenuAction("navigate", { section: "agents" }) },
        { label: "Files", accelerator: "CmdOrCtrl+5", click: () => sendMenuAction("navigate", { section: "files" }) },
        { label: "Shared Notes", accelerator: "CmdOrCtrl+6", click: () => sendMenuAction("navigate", { section: "notes" }) },
        { label: "Activity", accelerator: "CmdOrCtrl+7", click: () => sendMenuAction("navigate", { section: "activity" }) },
      ],
    },
    {
      label: "View",
      submenu: [
        { label: "Refresh", accelerator: "CmdOrCtrl+R", click: () => sendMenuAction("refresh") },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
        { role: "toggleDevTools" },
      ],
    },
    { role: "windowMenu" },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function createWindow(): Promise<void> {
  const isPreview = process.argv.includes("--preview") || process.env.FOUNDATION_PREVIEW === "1";
  const devUrl = process.env.ELECTRON_DEV_URL;

  const staticDir = resolveAssetPath([
    path.resolve(__dirname, "../../dist"),
    path.resolve(app.getAppPath(), "dist"),
  ]);
  const novncDir = resolveAssetPath([
    path.resolve(process.resourcesPath ?? "", "noVNC"),
    path.resolve(__dirname, "../../node_modules/@novnc/novnc"),
    path.resolve(app.getAppPath(), "node_modules/@novnc/novnc"),
  ]);
  const iconPath = resolveAssetPath([
    path.resolve(__dirname, "../../assets/icons/512x512.png"),
    path.resolve(app.getAppPath(), "assets/icons/512x512.png"),
  ]);

  let targetUrl: string;
  if (devUrl && isLoopbackUrl(devUrl)) {
    // In Electron dev mode, boot the local API server on 4177 (matches Vite proxy)
    localServer = new FoundationLocalServer({
      port: 4177,
      novncDir,
      initialPreview: isPreview,
    });
    await localServer.start();
    targetUrl = isPreview ? `${devUrl}?preview=1` : devUrl;
  } else {
    // Packaged / production mode: bind ephemeral loopback port 127.0.0.1:0
    localServer = new FoundationLocalServer({
      port: 0,
      staticDir,
      novncDir,
      initialPreview: isPreview,
    });
    const bound = await localServer.start();
    targetUrl = isPreview ? `${bound.url}/?preview=1` : bound.url;
  }

  mainWindow = new BrowserWindow({
    title: "Foundation",
    width: 1440,
    height: 940,
    minWidth: 1000,
    minHeight: 700,
    icon: iconPath,
    backgroundColor: "#141022",
    webPreferences: {
      preload: path.resolve(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  // Enforce strict localhost-only navigation inside Electron
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (!isLoopbackUrl(url)) {
      event.preventDefault();
      if (url.startsWith("https://") || url.startsWith("http://")) {
        void shell.openExternal(url);
      }
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isLoopbackUrl(url)) {
      return { action: "allow" };
    }
    if (url.startsWith("https://") || url.startsWith("http://")) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });

  await mainWindow.loadURL(targetUrl);

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

ipcMain.handle(
  "foundation:pick-file",
  async (_event, options?: { title?: string; filters?: Array<{ name: string; extensions: string[] }> }) => {
    const result = await dialog.showOpenDialog({
      title: options?.title ?? "Select file",
      properties: ["openFile"],
      filters: options?.filters,
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  },
);

ipcMain.handle(
  "foundation:save-file",
  async (_event, options?: { title?: string; defaultPath?: string; contentBase64?: string }) => {
    const result = await dialog.showSaveDialog({
      title: options?.title ?? "Export copy",
      defaultPath: options?.defaultPath,
    });
    if (result.canceled || !result.filePath) return null;
    if (options?.contentBase64 !== undefined) {
      const target = path.resolve(result.filePath);
      const dir = path.dirname(target);
      const tmp = path.join(dir, `.fdn-export-${crypto.randomBytes(8).toString("hex")}.tmp`);
      const bytes = Buffer.from(options.contentBase64, "base64");
      let fd: number | null = null;
      try {
        fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
        fs.writeFileSync(fd, bytes);
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fd = null;
        fs.renameSync(tmp, target);
      } catch (err) {
        if (fd !== null) {
          try {
            fs.closeSync(fd);
          } catch {
            // Ignore close errors
          }
        }
        try {
          fs.rmSync(tmp, { force: true });
        } catch {
          // Ignore cleanup errors
        }
        throw err;
      }
    }
    return result.filePath;
  },
);

app.setName("Foundation");

app.whenReady().then(async () => {
  buildAppMenu();
  await createWindow();

  app.on("activate", async () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      await createWindow();
    }
  });
});

app.on("window-all-closed", async () => {
  if (localServer) {
    await localServer.stop();
    localServer = null;
  }
  if (process.platform !== "darwin") {
    app.quit();
  }
});
