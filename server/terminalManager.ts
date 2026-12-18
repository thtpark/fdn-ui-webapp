import crypto from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

export interface TerminalSessionInfo {
  id: string;
  title: string;
  active: boolean;
  preview: boolean;
  vncUrl?: string;
}

type TerminalMessage = {
  type: "output" | "exit" | "vnc";
  data?: string;
  code?: number;
  url?: string;
};

interface ActiveTerminal {
  id: string;
  title: string;
  child: ChildProcessWithoutNullStreams | null;
  preview: boolean;
  vncUrl?: string;
  hasAttached: boolean;
  pendingOutput: string[];
  pendingOutputBytes: number;
  exited: boolean;
  exitCode?: number;
  listeners: Set<(msg: TerminalMessage) => void>;
}

const LOOPBACK_VNC_REGEX = /https?:\/\/(?:127\.0\.0\.1|localhost):\d+\/[^\s"'<>]+/i;
const MAX_PRE_ATTACH_BUFFER_BYTES = 64 * 1024;

export class TerminalManager {
  private sessions = new Map<string, ActiveTerminal>();

  public createSession(options: {
    title: string;
    executable: string;
    configuration?: string;
    args: string[];
    preview: boolean;
  }): TerminalSessionInfo {
    const id = `term_${crypto.randomUUID()}`;
    const session: ActiveTerminal = {
      id,
      title: options.title,
      child: null,
      preview: options.preview,
      hasAttached: false,
      pendingOutput: [],
      pendingOutputBytes: 0,
      exited: false,
      listeners: new Set(),
    };
    this.sessions.set(id, session);

    if (options.preview) {
      const commandPreview =
        options.args.length > 0
          ? `${options.executable} ${options.args.join(" ")}`
          : options.executable;
      const banner = [
        `\x1b[1;35m[Foundation Protected Terminal · Preview Mode]\x1b[0m\r\n`,
        `Command: ${commandPreview}\r\n`,
        `Notice: Preview mode does not open live SSH, PTY login, or remote VNC relays.\r\n`,
        `Type 'exit' or close this window to finish.\r\n\r\n$ `,
      ].join("");
      this.emitOutput(session, banner);
      return { id, title: options.title, active: true, preview: true };
    }

    // Use POSIX `script` to allocate a real PTY when available on Linux/macOS without native C++ addons
    let spawnCmd = options.executable;
    let spawnArgs = options.args;
    if (process.platform === "linux") {
      const quoted = [options.executable, ...options.args]
        .map((a) => `'${a.replace(/'/g, "'\\''")}'`)
        .join(" ");
      spawnCmd = "script";
      spawnArgs = ["-qefc", quoted, "/dev/null"];
    } else if (process.platform === "darwin") {
      spawnCmd = "script";
      spawnArgs = ["-q", "/dev/null", options.executable, ...options.args];
    }

    const childEnv: NodeJS.ProcessEnv = { ...process.env, TERM: "xterm-256color" };
    if (options.configuration) {
      childEnv.FDN_WORKER_CONFIG = options.configuration;
    }

    const child = spawn(spawnCmd, spawnArgs, {
      stdio: ["pipe", "pipe", "pipe"],
      env: childEnv,
    });
    session.child = child;

    const handleChunk = (buf: Buffer) => {
      const text = buf.toString("utf8");
      const match = LOOPBACK_VNC_REGEX.exec(text);
      if (match && !session.vncUrl) {
        session.vncUrl = match[0];
        this.broadcast(session, { type: "vnc", url: match[0] });
      }
      this.emitOutput(session, text);
    };

    child.stdout.on("data", handleChunk);
    child.stderr.on("data", handleChunk);
    child.on("error", (err) => {
      if (session.exited) return;
      session.exited = true;
      session.exitCode = 1;
      session.child = null;
      this.emitOutput(
        session,
        `\r\n\x1b[31mFailed to launch protected terminal: ${err.message}\x1b[0m\r\n`,
      );
      this.broadcast(session, { type: "exit", code: 1 });
    });
    child.on("close", (code) => {
      if (session.exited) return;
      const exitCode = code ?? 0;
      session.exited = true;
      session.exitCode = exitCode;
      session.child = null;
      this.emitOutput(
        session,
        `\r\n\x1b[90m[Protected terminal session exited with status ${exitCode}]\x1b[0m\r\n`,
      );
      this.broadcast(session, { type: "exit", code: exitCode });
    });

    return { id, title: options.title, active: true, preview: false };
  }

  public attach(id: string, listener: (msg: TerminalMessage) => void): () => void {
    const session = this.sessions.get(id);
    if (!session) {
      listener({ type: "output", data: "\x1b[31mSession not found.\x1b[0m\r\n" });
      listener({ type: "exit", code: 1 });
      return () => {};
    }
    session.listeners.add(listener);
    if (!session.hasAttached) {
      session.hasAttached = true;
      const buffered = session.pendingOutput;
      session.pendingOutput = [];
      session.pendingOutputBytes = 0;
      for (const chunk of buffered) {
        listener({ type: "output", data: chunk });
      }
    }
    if (session.vncUrl) {
      listener({ type: "vnc", url: session.vncUrl });
    }
    if (session.exited) {
      listener({ type: "exit", code: session.exitCode ?? 0 });
    }
    return () => {
      session.listeners.delete(listener);
    };
  }

  public writeInput(id: string, data: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    if (session.preview) {
      this.broadcast(session, { type: "output", data });
      if (data.includes("\r") || data.includes("\n")) {
        this.broadcast(session, {
          type: "output",
          data: "\r\n(preview terminal — live command execution is disabled)\r\n$ ",
        });
      }
      return;
    }
    session.child?.stdin.write(data, "utf8");
  }

  public closeSession(id: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    session.pendingOutput = [];
    session.pendingOutputBytes = 0;
    if (session.child && !session.child.killed) {
      session.child.kill("SIGTERM");
    }
    this.sessions.delete(id);
  }

  public closeAll(): void {
    for (const id of Array.from(this.sessions.keys())) {
      this.closeSession(id);
    }
  }

  private emitOutput(session: ActiveTerminal, data: string): void {
    if (session.listeners.size > 0) {
      this.broadcast(session, { type: "output", data });
      return;
    }
    if (session.hasAttached) {
      return;
    }
    const bytes = Buffer.byteLength(data, "utf8");
    if (session.pendingOutputBytes + bytes <= MAX_PRE_ATTACH_BUFFER_BYTES) {
      session.pendingOutput.push(data);
      session.pendingOutputBytes += bytes;
    }
  }

  private broadcast(session: ActiveTerminal, msg: TerminalMessage): void {
    for (const l of session.listeners) l(msg);
  }
}
