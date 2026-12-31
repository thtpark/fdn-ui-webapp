import crypto from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type {
  CLIFailure,
  CLIResponse,
  ConnectionSettings,
  JSONValue,
  Mutation,
  ObservationEvent,
  ReadQuery,
} from "../shared/types.js";
import { asBool, asNumber, asObject, asString, formatErrorMessage } from "../shared/types.js";
import {
  buildGlobalArgs,
  buildMutationArguments,
  buildReadArguments,
  isSubscribableQuery,
  queryKey,
  requiresProtectedTerminal,
  validateSettings,
} from "../shared/commands.js";
import { resolveCliCommand } from "../shared/commandPolicy.js";
import { PreviewCLIEngine } from "../shared/previewData.js";

function canonicalizeMutationForDispatch(
  mutation: Mutation,
): { mutation: Mutation; args: string[]; usesStdin: boolean } {
  if (requiresProtectedTerminal(mutation)) {
    throw {
      code: "invalid",
      message: "This action requires the app's explicit protected human terminal, never captured JSON.",
      retryable: false,
    } satisfies CLIFailure;
  }
  let canonical = mutation;
  if (mutation.kind === "cliCommand") {
    const resolved = resolveCliCommand(mutation);
    if (resolved.status === "protected_terminal") {
      throw {
        code: "invalid",
        message: resolved.reason,
        retryable: false,
      } satisfies CLIFailure;
    }
    if (resolved.status === "denied") {
      throw {
        code: resolved.code,
        message: resolved.reason,
        retryable: false,
      } satisfies CLIFailure;
    }
    canonical = resolved.mutation;
  }
  try {
    const built = buildMutationArguments(canonical);
    return { mutation: canonical, ...built };
  } catch (err) {
    const candidate = err as Partial<CLIFailure>;
    throw {
      code: typeof candidate?.code === "string" && candidate.code ? candidate.code : "invalid",
      message: formatErrorMessage(err, "Invalid mutation arguments."),
      retryable: false,
    } satisfies CLIFailure;
  }
}

export interface AgentCLIAdapter {
  query(q: ReadQuery): Promise<CLIResponse>;
  mutate(m: Mutation, operationId: string): Promise<CLIResponse>;
  setSubscriptions(queries: ReadQuery[]): Promise<void>;
  onObservation(listener: (event: ObservationEvent) => void): () => void;
  close(): Promise<void>;
}

function decodeCliEnvelope(stdout: string, exitCode: number | null): CLIResponse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    const err: CLIFailure = {
      code: "incompatible",
      message: "The CLI did not return a valid structured JSON envelope. No result was accepted.",
      retryable: false,
    };
    throw err;
  }
  const obj = asObject(parsed as JSONValue);
  if (!obj || typeof obj.ok !== "boolean") {
    const err: CLIFailure = {
      code: "incompatible",
      message: "CLI envelope missing boolean 'ok' field.",
      retryable: false,
    };
    throw err;
  }
  const warnings = Array.isArray(obj.warnings)
    ? obj.warnings.filter((w): w is string => typeof w === "string")
    : [];
  if (obj.ok) {
    if (exitCode !== null && exitCode !== 0) {
      const err: CLIFailure = {
        code: "incompatible",
        message: "CLI success envelope disagreed with non-zero exit status.",
        retryable: false,
      };
      throw err;
    }
    return {
      data: obj.data ?? null,
      operation_id: asString(obj.operation_id) ?? null,
      warnings,
    };
  }
  const errObj = asObject(obj.error);
  const failure: CLIFailure = {
    code: asString(errObj?.code) ?? "internal",
    message: asString(errObj?.message) ?? "CLI returned an unspecified error.",
    retryable: asBool(errObj?.retryable) ?? false,
  };
  throw failure;
}

class ObserverSession {
  private child: ChildProcessWithoutNullStreams | null = null;
  private ready = false;
  private readyResolvers: Array<{ resolve: () => void; reject: (err: unknown) => void }> = [];
  private pending = new Map<
    string,
    { resolve: (res: CLIResponse) => void; reject: (err: unknown) => void; timer: NodeJS.Timeout }
  >();
  private subscriptions = new Map<string, ReadQuery>();
  private listeners = new Set<(ev: ObservationEvent) => void>();
  private buffer = "";
  private closed = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectDelayMs = 1000;

  constructor(private readonly settings: ConnectionSettings) {}

  public get started(): boolean {
    return this.child !== null;
  }

  public onEvent(listener: (ev: ObservationEvent) => void): () => void {
    this.listeners.add(listener);
    listener({ type: "connection", live: this.ready });
    return () => this.listeners.delete(listener);
  }

  private emit(ev: ObservationEvent): void {
    for (const l of this.listeners) l(ev);
  }

  private start(): Promise<void> {
    if (this.ready && this.child) return Promise.resolve();
    if (!this.child) {
      const args = buildGlobalArgs(this.settings, ["observe"]);
      const child = spawn(this.settings.executable, args, {
        stdio: ["pipe", "pipe", "pipe"],
        env: process.env,
      });
      this.child = child;
      this.buffer = "";

      const startupTimer = setTimeout(() => {
        if (!this.ready) {
          this.failAll({
            code: "unavailable",
            message: "CLI observer startup timed out.",
            retryable: true,
          });
        }
      }, 15000);

      child.stdout.on("data", (chunk: Buffer) => {
        this.buffer += chunk.toString("utf8");
        if (this.buffer.length > 16 * 1024 * 1024) {
          this.failAll({
            code: "incompatible",
            message: "Observer frame exceeded 16 MiB.",
            retryable: false,
          });
          return;
        }
        let nl = this.buffer.indexOf("\n");
        while (nl >= 0) {
          const line = this.buffer.slice(0, nl).trim();
          this.buffer = this.buffer.slice(nl + 1);
          if (line) this.handleFrame(line, startupTimer);
          nl = this.buffer.indexOf("\n");
        }
      });

      child.stderr.on("data", () => {
        // Drain stderr so pipe never blocks
      });

      child.on("error", (err) => {
        clearTimeout(startupTimer);
        this.failAll({
          code: "transport",
          message: `Could not launch local observer: ${err.message}`,
          retryable: true,
        });
      });

      child.on("exit", () => {
        clearTimeout(startupTimer);
        this.failAll({
          code: "unavailable",
          message: "The CLI observer closed. Reconnect to revalidate visible resources.",
          retryable: true,
        });
      });
    }

    return new Promise<void>((resolve, reject) => {
      if (this.ready) return resolve();
      this.readyResolvers.push({ resolve, reject });
    });
  }

  private handleFrame(line: string, startupTimer: NodeJS.Timeout): void {
    let frame: JSONValue;
    try {
      frame = JSON.parse(line) as JSONValue;
    } catch {
      this.failAll({ code: "incompatible", message: "Malformed observer frame.", retryable: false });
      return;
    }
    const obj = asObject(frame);
    if (!obj || asNumber(obj.protocol) !== 1 || !asString(obj.type)) {
      this.failAll({
        code: "incompatible",
        message: "This CLI does not implement observer protocol 1.",
        retryable: false,
      });
      return;
    }
    const errObj = asObject(obj.error);
    const fault: CLIFailure | null = errObj
      ? {
          code: asString(errObj.code) ?? "internal",
          message: asString(errObj.message) ?? "Observer fault",
          retryable: asBool(errObj.retryable) ?? false,
        }
      : null;

    const type = asString(obj.type);
    if (type === "ready") {
      clearTimeout(startupTimer);
      const data = asObject(obj.data);
      if (asNumber(data?.api_version) !== 2 || asNumber(data?.schema_version) !== 2) {
        this.failAll({
          code: "incompatible",
          message: "Incompatible observer API/schema contract (expected version 2).",
          retryable: false,
        });
        return;
      }
      this.ready = true;
      this.reconnectDelayMs = 1000;
      for (const r of this.readyResolvers) r.resolve();
      this.readyResolvers = [];
      this.emit({ type: "connection", live: true });
      if (this.subscriptions.size > 0) {
        void this.subscribe(Array.from(this.subscriptions.values())).catch(() => {});
      }
      return;
    }
    if (type === "result") {
      const id = asString(obj.id);
      if (!id) return;
      const waiter = this.pending.get(id);
      if (!waiter) return;
      this.pending.delete(id);
      clearTimeout(waiter.timer);
      if (fault) waiter.reject(fault);
      else waiter.resolve({ data: obj.data ?? null, operation_id: null, warnings: [] });
      return;
    }
    if (type === "snapshot") {
      const rawQuery = asObject(obj.query) as unknown as ReadQuery | undefined;
      if (!rawQuery?.kind) return;
      const key = queryKey(rawQuery);
      if (!this.subscriptions.has(key)) return;
      if (fault) {
        this.emit({ type: "failure", queryKey: key, query: rawQuery, failure: fault });
      } else {
        this.emit({
          type: "snapshot",
          queryKey: key,
          query: rawQuery,
          response: { data: obj.data ?? null, operation_id: null, warnings: [] },
        });
      }
      return;
    }
    if (type === "connection") {
      if (fault) {
        this.emit({ type: "failure", failure: fault });
        this.emit({ type: "connection", live: false });
      } else {
        this.emit({ type: "connection", live: asBool(asObject(obj.data)?.live) === true });
      }
    }
  }

  private async request(payload: Record<string, unknown>): Promise<CLIResponse> {
    await this.start();
    if (!this.child || this.pending.size >= 32) {
      throw { code: "unavailable", message: "Observer request budget exceeded.", retryable: true };
    }
    const id = `read_${crypto.randomUUID()}`;
    const line = JSON.stringify({ id, ...payload }) + "\n";
    return new Promise<CLIResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject({ code: "unavailable", message: "Observer read timed out.", retryable: true });
      }, 32000);
      this.pending.set(id, { resolve, reject, timer });
      this.child?.stdin.write(line, "utf8");
    });
  }

  public query(q: ReadQuery): Promise<CLIResponse> {
    buildReadArguments(q);
    return this.request({ op: "get", query: q });
  }

  public async subscribe(queries: ReadQuery[]): Promise<void> {
    const filtered = queries.filter((q) => {
      if (!q || typeof q !== "object" || !isSubscribableQuery(q.kind)) return false;
      try {
        buildReadArguments(q);
        return true;
      } catch {
        return false;
      }
    });
    const map = new Map<string, ReadQuery>();
    for (const q of filtered) {
      map.set(queryKey(q), q);
      if (map.size >= 32) break;
    }
    this.subscriptions = map;
    if (!this.child && map.size === 0) return;
    await this.request({ op: "subscribe", queries: Array.from(map.values()) });
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer || this.subscriptions.size === 0) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, 5000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closed || this.subscriptions.size === 0) return;
      void this.start().catch(() => {
        this.scheduleReconnect();
      });
    }, delay);
  }

  private failAll(failure: CLIFailure): void {
    this.ready = false;
    const child = this.child;
    this.child = null;
    if (child && !child.killed) {
      child.kill("SIGTERM");
    }
    for (const r of this.readyResolvers) r.reject(failure);
    this.readyResolvers = [];
    for (const [, w] of this.pending) {
      clearTimeout(w.timer);
      w.reject(failure);
    }
    this.pending.clear();
    this.emit({ type: "connection", live: false });
    if (!this.closed && failure.retryable) {
      this.scheduleReconnect();
    }
  }

  public async close(): Promise<void> {
    this.closed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.subscriptions.clear();
    this.failAll({
      code: "cancelled",
      message: "Local observation closed; no write was retried.",
      retryable: false,
    });
  }
}

export class LocalCLIAdapter implements AgentCLIAdapter {
  private readonly observer: ObserverSession;
  private writeChain: Promise<unknown> = Promise.resolve();

  constructor(private readonly settings: ConnectionSettings) {
    validateSettings(settings);
    this.observer = new ObserverSession(settings);
  }

  private spawnOnce(
    commandArgs: string[],
    options?: { stdin?: string; operationId?: string; revision?: number; timeoutSeconds?: number },
  ): Promise<CLIResponse> {
    const args = buildGlobalArgs(this.settings, commandArgs, options);
    return new Promise<CLIResponse>((resolve, reject) => {
      const child = spawn(this.settings.executable, args, {
        stdio: ["pipe", "pipe", "pipe"],
        env: process.env,
      });
      let stdout = "";
      let stderr = "";
      const timeoutMs = ((options?.timeoutSeconds ?? 30) + 5) * 1000;
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        reject({
          code: "unavailable",
          message: "CLI command timed out. Preserve any operation proposal for reconciliation.",
          retryable: true,
        } satisfies CLIFailure);
      }, timeoutMs);

      // Decode across chunk boundaries. A history page has a 256 KiB
      // payload budget, plus envelope, escaping and diagnostic overhead.
      let bytes = 0;
      const collect = (chunk: string) => {
        if (commandArgs[0] !== "history") return true;
        bytes += Buffer.byteLength(chunk);
        if (bytes <= 1024 * 1024) return true;
        child.kill("SIGTERM");
        reject({ code: "incompatible", message: "History page exceeds the output limit.",
          retryable: false } satisfies CLIFailure);
        return false;
      };
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        if (collect(chunk)) stdout += chunk;
      });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        if (collect(chunk)) stderr += chunk;
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        reject({
          code: "transport",
          message: `Could not execute ${this.settings.executable}: ${err.message}`,
          retryable: true,
        } satisfies CLIFailure);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        try {
          const response = decodeCliEnvelope(stdout.trim(), code);
          resolve(response);
        } catch (err) {
          if (stderr.trim() && (err as CLIFailure).code === "incompatible") {
            reject({
              code: "unavailable",
              message: stderr.trim().slice(0, 600),
              retryable: false,
            } satisfies CLIFailure);
          } else {
            reject(err);
          }
        }
      });

      if (options?.stdin) {
        child.stdin.write(options.stdin, "utf8");
      }
      child.stdin.end();
    });
  }

  public async query(q: ReadQuery): Promise<CLIResponse> {
    const direct = [
      "additionStatus", "assistanceStatus", "sharingStatus", "provider",
      "foundationHistory", "serverHistory",
    ].includes(q.kind);
    const offline = ["version", "help", "guides", "guide"].includes(q.kind);
    if (!direct && (!offline || this.observer.started)) {
      try {
        return await this.observer.query(q);
      } catch (err) {
        const failure = err as CLIFailure;
        const msg = failure?.message?.toLowerCase() ?? "";
        const transient =
          failure?.code === "unavailable" ||
          failure?.code === "transport" ||
          failure?.retryable === true ||
          msg.includes("not ready");
        if (!transient) {
          throw err;
        }
      }
    }
    return this.spawnOnce(buildReadArguments(q));
  }

  public mutate(m: Mutation, operationId: string): Promise<CLIResponse> {
    let prepared: { mutation: Mutation; args: string[]; usesStdin: boolean };
    try {
      prepared = canonicalizeMutationForDispatch(m);
    } catch (err) {
      return Promise.reject(err);
    }
    const { mutation: canonical, args, usesStdin } = prepared;
    const stdinBody = canonical.body ?? {};
    const run = async (): Promise<CLIResponse> => {
      const response = await this.spawnOnce(args, {
        stdin: usesStdin ? JSON.stringify(stdinBody) : undefined,
        operationId,
        revision: canonical.revision,
      });
      if (response.operation_id && response.operation_id !== operationId) {
        throw {
          code: "incompatible",
          message: "The write response belongs to a different operation. Preserve the original proposal.",
          retryable: false,
        } satisfies CLIFailure;
      }
      return response;
    };
    const next = this.writeChain.then(run, run);
    this.writeChain = next.catch(() => {});
    return next;
  }

  public setSubscriptions(queries: ReadQuery[]): Promise<void> {
    return this.observer.subscribe(queries);
  }

  public onObservation(listener: (event: ObservationEvent) => void): () => void {
    return this.observer.onEvent(listener);
  }

  public close(): Promise<void> {
    return this.observer.close();
  }
}

export class PreviewCLIAdapter implements AgentCLIAdapter {
  public readonly engine = new PreviewCLIEngine();

  public async query(q: ReadQuery): Promise<CLIResponse> {
    buildReadArguments(q);
    return this.engine.query(q);
  }

  public async mutate(m: Mutation, operationId: string): Promise<CLIResponse> {
    const prepared = canonicalizeMutationForDispatch(m);
    return this.engine.mutate(prepared.mutation, operationId);
  }

  public async setSubscriptions(queries: ReadQuery[]): Promise<void> {
    this.engine.setSubscriptions(queries);
  }

  public onObservation(listener: (event: ObservationEvent) => void): () => void {
    const unsub = this.engine.onEvent(listener);
    listener({ type: "connection", live: true });
    return unsub;
  }

  public async close(): Promise<void> {
    // Nothing to close in preview mode
  }
}
