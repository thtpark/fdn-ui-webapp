import crypto from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

export interface TerminalSessionInfo {
  id: string;
  title: string;
  active: boolean;
  vncUrl?: string;
}

export interface TerminalSessionOptions {
  title: string;
  executable: string;
  args: string[];
  preview: boolean;
}

export type TerminalStreamMessage = {
  type: "output" | "exit" | "vnc";
  data?: string;
  code?: number;
  url?: string;
};

export interface TerminalSessionManager {
  createSession(options: TerminalSessionOptions): TerminalSessionInfo;
  attach(id: string, listener: (msg: TerminalStreamMessage) => void): () => void;
  writeInput(id: string, data: string): void;
  closeSession(id: string): void;
  closeAll(): void;
}

interface ActiveTerminal {
  id: string;
  title: string;
  child: ChildProcessWithoutNullStreams | null;
  preview: boolean;
  vncUrl?: string;
  listeners: Set<(msg: { type: "output" | "exit" | "vnc"; data?: string; code?: number; url?: string }) => void>;
}

const LOOPBACK_VNC_REGEX = /https?:\/\/(?:127\.0\.0\.1|localhost):\d+\/[^\s"'<>]+/i;

export class TerminalManager implements TerminalSessionManager {
  private sessions = new Map<string, ActiveTerminal>();

  public createSession(options: TerminalSessionOptions): TerminalSessionInfo {
    const id = `term_${crypto.randomUUID()}`;
    const session: ActiveTerminal = {
      id,
      title: options.title,
      child: null,
      preview: options.preview,
      listeners: new Set(),
    };
    this.sessions.set(id, session);

    if (options.preview) {
      setTimeout(() => {
        const banner = [
          `\x1b[1;35m[Foundation Protected Terminal · Preview Mode]\x1b[0m\r\n`,
          `Command: ${options.executable} ${options.args.join(" ")}\r\n`,
          `Notice: Preview mode does not open live SSH, PTY login, or remote VNC relays.\r\n`,
          `Type 'exit' or close this window to finish.\r\n\r\n$ `,
        ].join("");
        this.broadcast(session, { type: "output", data: banner });
      }, 60);
      return { id, title: options.title, active: true };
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

    const child = spawn(spawnCmd, spawnArgs, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, TERM: "xterm-256color" },
    });
    session.child = child;

    const handleChunk = (buf: Buffer) => {
      const text = buf.toString("utf8");
      const match = LOOPBACK_VNC_REGEX.exec(text);
      if (match && !session.vncUrl) {
        session.vncUrl = match[0];
        this.broadcast(session, { type: "vnc", url: match[0] });
      }
      this.broadcast(session, { type: "output", data: text });
    };

    child.stdout.on("data", handleChunk);
    child.stderr.on("data", handleChunk);
    child.on("error", (err) => {
      this.broadcast(session, {
        type: "output",
        data: `\r\n\x1b[31mFailed to launch protected terminal: ${err.message}\x1b[0m\r\n`,
      });
      this.broadcast(session, { type: "exit", code: 1 });
    });
    child.on("close", (code) => {
      this.broadcast(session, {
        type: "output",
        data: `\r\n\x1b[90m[Protected terminal session exited with status ${code ?? 0}]\x1b[0m\r\n`,
      });
      this.broadcast(session, { type: "exit", code: code ?? 0 });
      session.child = null;
    });

    return { id, title: options.title, active: true };
  }

  public attach(
    id: string,
    listener: (msg: { type: "output" | "exit" | "vnc"; data?: string; code?: number; url?: string }) => void,
  ): () => void {
    const session = this.sessions.get(id);
    if (!session) {
      listener({ type: "output", data: "\x1b[31mSession not found.\x1b[0m\r\n" });
      listener({ type: "exit", code: 1 });
      return () => {};
    }
    session.listeners.add(listener);
    if (session.vncUrl) {
      listener({ type: "vnc", url: session.vncUrl });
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

  private broadcast(
    session: ActiveTerminal,
    msg: { type: "output" | "exit" | "vnc"; data?: string; code?: number; url?: string },
  ): void {
    for (const l of session.listeners) l(msg);
  }
}
