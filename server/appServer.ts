import crypto from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import type {
  AgentSnapshot,
  ChatConversation,
  ChatProviderId,
  CLIFailure,
  CLIResponse,
  ConnectionSettings,
  ConnectionSnapshot,
  IdentityBinding,
  JSONValue,
  Mutation,
  ObservationEvent,
  ProposalRecord,
  ReadQuery,
} from "../shared/types.js";
import {
  asArray,
  asBool,
  asNumber,
  asObject,
  asString,
  formatErrorMessage,
  isOutcomeUnknown,
} from "../shared/types.js";
import {
  buildMutationArguments,
  validateNoteChangeReason,
  validateOperationId,
} from "../shared/commands.js";
import { findBodyIdentityOverrideKey } from "../shared/commandPolicy.js";
import { isRecurrenceTaskChangePayload, validateRecurrenceChangeBody } from "../shared/recurrence.js";
import { checkTerminalLaunchPolicy, checkWritePolicy } from "../shared/writePolicy.js";
import type { SavedTaskFilter } from "../shared/navigation.js";
import { applyLoopbackHeaders, verifyLoopbackRequest } from "./loopback.js";
import { LocalCLIAdapter, PreviewCLIAdapter, type AgentCLIAdapter } from "./cliClient.js";
import { defaultConnectionSettings, PrivateStore } from "./privateStore.js";
import {
  checkChatProviderReadiness,
  discoverChatProviders,
  FounderChatService,
  isChatProviderId,
  type ChatMutationExecutionOutcome,
  type ChatPolicyDecision,
} from "./founderChatEngine.js";
import {
  TerminalManager,
  type TerminalSessionInfo,
  type TerminalSessionManager,
} from "./terminalManager.js";
import { discoverInstalledCLIs, isValidExecutablePath, pickBestInstalledCLI } from "./cliDiscovery.js";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
};

function parseIdentityBinding(value: JSONValue): IdentityBinding {
  const obj = asObject(value);
  const instance_id = asString(obj?.instance_id)?.trim();
  const agent_id = asString(obj?.agent_id)?.trim();
  const device_id = asString(obj?.device_id)?.trim() || agent_id;
  const generation = asNumber(obj?.generation);
  if (
    !instance_id ||
    !agent_id ||
    !device_id ||
    generation === undefined ||
    !Number.isInteger(generation) ||
    generation <= 0
  ) {
    throw new Error("Invalid identity binding from CLI.");
  }
  return { instance_id, agent_id, device_id, generation };
}

function parseAgentSnapshot(value: JSONValue): AgentSnapshot {
  const root = asObject(value);
  const raw = asObject(root?.agent) ?? root;
  const id = asString(raw?.id);
  const name = asString(raw?.name);
  const mode = asString(raw?.mode);
  const revision = asNumber(raw?.revision);
  const founder = asBool(raw?.founder);
  const active = asBool(raw?.active);
  if (
    !raw ||
    !id ||
    !name ||
    (mode !== "ai" && mode !== "manual") ||
    !revision ||
    founder === undefined ||
    active === undefined
  ) {
    throw new Error("Authoritative agent snapshot is invalid.");
  }
  return {
    raw,
    id,
    name,
    mode,
    revision,
    founder,
    active: active && asBool(raw.banned) !== true,
  };
}

async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    total += buf.length;
    if (total > 8 * 1024 * 1024) {
      throw {
        code: "invalid",
        message: "Request body exceeded 8 MiB limit.",
        retryable: false,
      } satisfies CLIFailure;
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw {
      code: "invalid",
      message: "Request body must be valid JSON.",
      retryable: false,
    } satisfies CLIFailure;
  }
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(payload));
}

function normalizeCliFailure(err: unknown): CLIFailure {
  if (err && typeof err === "object") {
    const obj = err as Partial<CLIFailure>;
    const code = typeof obj.code === "string" && obj.code ? obj.code : "internal";
    const retryable = typeof obj.retryable === "boolean" ? obj.retryable : false;
    return {
      code,
      message: formatErrorMessage(err, "CLI command failed."),
      retryable,
    };
  }
  return {
    code: "internal",
    message: formatErrorMessage(err, "CLI command failed."),
    retryable: false,
  };
}

export interface EmbeddedAsset {
  contentType: string;
  content: Buffer;
}

export interface FoundationServerOptions {
  port?: number;
  staticDir?: string;
  novncDir?: string;
  embeddedAssets?: Map<string, EmbeddedAsset>;
  initialPreview?: boolean;
  storeRoot?: string;
  createCliAdapter?: (settings: ConnectionSettings) => AgentCLIAdapter;
  chatService?: FounderChatService;
  terminalManager?: TerminalSessionManager;
}

type AuthorizedMutationResult =
  | {
      outcome: "accepted";
      response: CLIResponse;
      proposal: ProposalRecord;
      snapshot: ConnectionSnapshot;
    }
  | {
      outcome: "denied";
      status: number;
      error: CLIFailure;
      snapshot: ConnectionSnapshot;
    }
  | {
      outcome: "rejected" | "uncertain";
      error: CLIFailure;
      proposal: ProposalRecord;
      snapshot: ConnectionSnapshot;
    };

class MutationGate {
  private locked = false;
  private closed = false;
  private waiters: Array<(acquired: boolean) => void> = [];

  public async acquire(): Promise<boolean> {
    if (this.closed) return false;
    if (!this.locked) {
      this.locked = true;
      return true;
    }
    return new Promise<boolean>((resolve) => {
      this.waiters.push(resolve);
    });
  }

  public release(): void {
    while (this.waiters.length > 0) {
      const next = this.waiters.shift()!;
      if (this.closed) {
        next(false);
        continue;
      }
      next(true);
      return;
    }
    this.locked = false;
  }

  public close(): void {
    this.closed = true;
    const pending = this.waiters;
    this.waiters = [];
    for (const waiter of pending) {
      waiter(false);
    }
  }
}

export class FoundationLocalServer {
  private readonly httpServer: http.Server;
  private readonly wss: WebSocketServer;
  private readonly clients = new Set<WebSocket>();
  private readonly chatService: FounderChatService;
  private readonly terminalManager: TerminalSessionManager;

  private store: PrivateStore | null = null;
  private readonly ephemeralPreviewRoots = new Set<string>();
  private loadedPersistedSettings = false;
  private cli: AgentCLIAdapter | null = null;
  private mutationGate: MutationGate | null = null;
  private unsubObserver: (() => void) | null = null;
  private connected = false;
  private preview = false;
  private connectionEpoch = 0;
  private settings: ConnectionSettings;
  private version: JSONValue | undefined;
  private binding: IdentityBinding | undefined;
  private actor: AgentSnapshot | undefined;
  private availableCommands: string[] = [];

  public readonly staticDir?: string;
  public readonly novncDir?: string;
  public readonly embeddedAssets?: Map<string, EmbeddedAsset>;
  public port = 0;

  constructor(private readonly options: FoundationServerOptions = {}) {
    this.staticDir = options.staticDir;
    this.novncDir = options.novncDir;
    this.embeddedAssets = options.embeddedAssets;
    this.chatService = options.chatService ?? new FounderChatService();
    this.terminalManager = options.terminalManager ?? new TerminalManager();
    if (options.initialPreview) {
      this.store = null;
      this.settings = defaultConnectionSettings();
      this.loadedPersistedSettings = false;
    } else {
      this.store = new PrivateStore({ root: options.storeRoot, preview: false });
      this.settings = this.store.getSettings();
      this.loadedPersistedSettings = true;
    }

    this.httpServer = http.createServer((req, res) => {
      void this.handleHttp(req, res);
    });

    this.wss = new WebSocketServer({ noServer: true });

    this.httpServer.on("upgrade", (req, socket, head) => {
      const check = verifyLoopbackRequest(req);
      if (!check.ok) {
        socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/ws" || url.pathname.startsWith("/ws/terminal/")) {
        this.wss.handleUpgrade(req, socket, head, (ws) => {
          this.handleWsConnection(ws, url);
        });
      } else {
        socket.destroy();
      }
    });
  }

  public async start(): Promise<{ host: "127.0.0.1"; port: number; url: string }> {
    const requestedPort = this.options.port ?? 4177;
    await new Promise<void>((resolve, reject) => {
      this.httpServer.once("error", reject);
      // STRICTLY bind only to loopback 127.0.0.1
      this.httpServer.listen(requestedPort, "127.0.0.1", () => {
        const addr = this.httpServer.address();
        if (addr && typeof addr === "object") {
          this.port = addr.port;
        }
        resolve();
      });
    });

    if (this.options.initialPreview) {
      await this.connect({ preview: true });
    }

    return {
      host: "127.0.0.1",
      port: this.port,
      url: `http://127.0.0.1:${this.port}`,
    };
  }

  private createPreviewStore(): PrivateStore {
    if (this.options.storeRoot) {
      const previewBase = path.join(this.options.storeRoot, ".preview");
      fs.mkdirSync(previewBase, { recursive: true, mode: 0o700 });
      try {
        fs.chmodSync(previewBase, 0o700);
      } catch {
        // Best-effort on filesystems without POSIX permissions
      }
      const root = fs.mkdtempSync(path.join(previewBase, "session-"));
      this.ephemeralPreviewRoots.add(root);
      return new PrivateStore({ root, preview: true });
    }
    const store = new PrivateStore({ preview: true });
    this.ephemeralPreviewRoots.add(store.root);
    return store;
  }

  private cleanupEphemeralPreviewRoots(): void {
    for (const root of this.ephemeralPreviewRoots) {
      try {
        fs.rmSync(root, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of disposable preview directories
      }
    }
    this.ephemeralPreviewRoots.clear();
    if (this.options.storeRoot) {
      const previewBase = path.join(this.options.storeRoot, ".preview");
      try {
        if (fs.existsSync(previewBase) && fs.readdirSync(previewBase).length === 0) {
          fs.rmdirSync(previewBase);
        }
      } catch {
        // Best-effort cleanup of empty preview container
      }
    }
  }

  public async stop(): Promise<void> {
    await this.disconnect();
    this.terminalManager.closeAll();
    for (const ws of this.clients) {
      ws.close();
    }
    this.clients.clear();
    if (this.httpServer.listening) {
      await new Promise<void>((resolve) => this.httpServer.close(() => resolve()));
    }
    if (this.store?.preview) {
      this.store = null;
    }
    this.cleanupEphemeralPreviewRoots();
  }

  public getConnectionSnapshot(): ConnectionSnapshot {
    const proposals =
      this.connected && this.binding && this.store ? this.store.listProposals(this.binding) : [];
    const unresolvedCount = proposals.filter(
      (p) => p.state === "uncertain" || p.state === "sending",
    ).length;
    return {
      connected: this.connected,
      preview: this.preview,
      settings: this.settings,
      version: this.version,
      binding: this.binding,
      actor: this.actor,
      availableCommands: this.availableCommands,
      unresolvedCount,
    };
  }

  private isCurrentConnection(epoch: number, cli: AgentCLIAdapter): boolean {
    return this.connected && this.connectionEpoch === epoch && this.cli === cli;
  }

  private broadcastWs(message: Record<string, unknown>): void {
    const encoded = JSON.stringify(message);
    for (const ws of this.clients) {
      if (ws.readyState === ws.OPEN) {
        ws.send(encoded);
      }
    }
  }

  private handleWsConnection(ws: WebSocket, url: URL): void {
    if (url.pathname.startsWith("/ws/terminal/")) {
      const termId = decodeURIComponent(url.pathname.slice("/ws/terminal/".length));
      const detach = this.terminalManager.attach(termId, (msg) => {
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
      });
      ws.on("message", (raw) => {
        try {
          const parsed = JSON.parse(raw.toString("utf8")) as { type?: string; data?: string };
          if (parsed.type === "input" && typeof parsed.data === "string") {
            this.terminalManager.writeInput(termId, parsed.data);
          }
        } catch {
          // Ignore malformed terminal input
        }
      });
      ws.on("close", () => {
        detach();
      });
      return;
    }

    this.clients.add(ws);
    ws.send(JSON.stringify({ type: "connection_snapshot", snapshot: this.getConnectionSnapshot() }));
    ws.on("close", () => {
      this.clients.delete(ws);
    });
  }

  public async connect(params: {
    preview?: boolean;
    settings?: ConnectionSettings;
  }): Promise<ConnectionSnapshot> {
    await this.disconnect();
    const connectEpoch = this.connectionEpoch;
    const preview = params.preview === true;
    if (preview) {
      this.store = this.createPreviewStore();
    } else {
      this.store = new PrivateStore({ root: this.options.storeRoot, preview: false });
      if (params.settings) {
        let nextSettings = { ...params.settings };
        if (!isValidExecutablePath(nextSettings.executable)) {
          const discovered = pickBestInstalledCLI();
          if (discovered && !nextSettings.executable.trim()) {
            nextSettings = {
              executable: discovered.executable,
              configuration: nextSettings.configuration || discovered.configuration,
            };
          }
        }
        this.settings = nextSettings;
        this.store.saveSettings(this.settings);
        this.loadedPersistedSettings = true;
      } else {
        if (!this.loadedPersistedSettings) {
          this.settings = this.store.getSettings();
          this.loadedPersistedSettings = true;
        }
        if (!isValidExecutablePath(this.settings.executable)) {
          const discovered = pickBestInstalledCLI();
          if (discovered) {
            this.settings = {
              executable: discovered.executable,
              configuration: discovered.configuration,
            };
          }
        }
      }
    }

    const adapter: AgentCLIAdapter = preview
      ? new PreviewCLIAdapter()
      : this.options.createCliAdapter
        ? this.options.createCliAdapter(this.settings)
        : new LocalCLIAdapter(this.settings);

    try {
      const versionRes = await adapter.query({ kind: "version" });
      const versionObj = asObject(versionRes.data);
      if (asNumber(versionObj?.api_version) !== 2 || asNumber(versionObj?.schema_version) !== 2) {
        throw new Error("Incompatible CLI contract: requires API version 2 and schema version 2.");
      }

      const [helpRes, identityRes, statusRes] = await Promise.all([
        adapter.query({ kind: "help" }),
        adapter.query({ kind: "identity" }),
        adapter.query({ kind: "status" }),
      ]);

      const binding = parseIdentityBinding(identityRes.data);
      const actor = parseAgentSnapshot(statusRes.data);
      if (actor.id !== binding.agent_id) {
        throw new Error("Active actor ID does not match local identity binding.");
      }

      const commands = (asArray(asObject(helpRes.data)?.commands) ?? [])
        .map((c) => asString(c) ?? "")
        .filter(Boolean);

      if (this.connectionEpoch !== connectEpoch) {
        throw {
          code: "cancelled",
          message: "Connection superseded before completing.",
          retryable: false,
        } satisfies CLIFailure;
      }

      this.connectionEpoch += 1;
      const epoch = this.connectionEpoch;
      this.mutationGate?.close();
      this.mutationGate = new MutationGate();
      this.cli = adapter;
      this.version = versionRes.data;
      this.binding = binding;
      this.actor = actor;
      this.availableCommands = commands;
      this.preview = preview;
      this.connected = true;

      this.unsubObserver = adapter.onObservation((event: ObservationEvent) => {
        if (!this.isCurrentConnection(epoch, adapter)) {
          return;
        }
        if (event.type === "snapshot" && event.query.kind === "status") {
          try {
            const nextActor = parseAgentSnapshot(event.response.data);
            this.applyActorSnapshot(nextActor);
          } catch {
            // Keep previous actor snapshot
          }
        }
        this.broadcastWs({ type: "observation", event });
      });

      const snapshot = this.getConnectionSnapshot();
      this.broadcastWs({ type: "connection_snapshot", snapshot });
      return snapshot;
    } catch (err) {
      await adapter.close();
      if (this.connectionEpoch === connectEpoch) {
        this.connected = false;
        this.preview = false;
        this.cli = null;
        this.mutationGate?.close();
        this.mutationGate = null;
      }
      throw err;
    }
  }

  public async disconnect(): Promise<ConnectionSnapshot> {
    this.connectionEpoch += 1;
    this.mutationGate?.close();
    this.mutationGate = null;
    this.terminalManager.closeAll();
    this.chatService.cancelAllPendingConfirmations("Connection closed before confirmation.");
    if (this.unsubObserver) {
      this.unsubObserver();
      this.unsubObserver = null;
    }
    const prevCli = this.cli;
    this.cli = null;
    this.connected = false;
    this.preview = false;
    this.binding = undefined;
    this.actor = undefined;
    this.version = undefined;
    this.availableCommands = [];
    if (prevCli) {
      await prevCli.close();
    }
    const snapshot = this.getConnectionSnapshot();
    this.broadcastWs({ type: "connection_snapshot", snapshot });
    return snapshot;
  }

  private applyActorSnapshot(nextActor: AgentSnapshot): boolean {
    if (
      this.actor &&
      this.actor.id === nextActor.id &&
      nextActor.revision < this.actor.revision
    ) {
      return false;
    }
    const changed =
      !this.actor ||
      this.actor.id !== nextActor.id ||
      this.actor.name !== nextActor.name ||
      this.actor.mode !== nextActor.mode ||
      this.actor.revision !== nextActor.revision ||
      this.actor.active !== nextActor.active ||
      this.actor.founder !== nextActor.founder;
    this.actor = nextActor;
    if (changed) {
      this.broadcastWs({ type: "connection_snapshot", snapshot: this.getConnectionSnapshot() });
    }
    return changed;
  }

  private async refreshAuthoritativeActor(
    expectedEpoch?: number,
  ): Promise<
    | {
        ok: true;
        actor: AgentSnapshot;
        binding: IdentityBinding;
        cli: AgentCLIAdapter;
        store: PrivateStore;
        settings: ConnectionSettings;
        epoch: number;
      }
    | { ok: false; status: number; error: CLIFailure }
  > {
    if (!this.connected || !this.cli || !this.binding || !this.actor || !this.store) {
      return {
        ok: false,
        status: 400,
        error: {
          code: "prerequisite",
          message: "Connect to Foundation before publishing changes.",
          retryable: false,
        },
      };
    }
    if (expectedEpoch !== undefined && expectedEpoch !== this.connectionEpoch) {
      return {
        ok: false,
        status: 403,
        error: {
          code: "permission-denied",
          message: "Connection changed before execution.",
          retryable: false,
        },
      };
    }
    const cli = this.cli;
    const binding = this.binding;
    const store = this.store;
    const settings = this.settings;
    const epochAtStart = this.connectionEpoch;

    try {
      const statusRes = await cli.query({ kind: "status" });
      if (
        !this.isCurrentConnection(epochAtStart, cli) ||
        !this.binding ||
        (expectedEpoch !== undefined && expectedEpoch !== this.connectionEpoch)
      ) {
        return {
          ok: false,
          status: 403,
          error: {
            code: "permission-denied",
            message: "Connection changed before execution.",
            retryable: false,
          },
        };
      }
      const nextActor = parseAgentSnapshot(statusRes.data);
      if (nextActor.id !== binding.agent_id) {
        return {
          ok: false,
          status: 403,
          error: {
            code: "permission-denied",
            message: "Active actor ID no longer matches local identity binding.",
            retryable: false,
          },
        };
      }
      this.applyActorSnapshot(nextActor);
      return { ok: true, actor: this.actor ?? nextActor, binding, cli, store, settings, epoch: epochAtStart };
    } catch (err) {
      if (
        !this.isCurrentConnection(epochAtStart, cli) ||
        !this.binding ||
        (expectedEpoch !== undefined && expectedEpoch !== this.connectionEpoch)
      ) {
        return {
          ok: false,
          status: 403,
          error: {
            code: "permission-denied",
            message: "Connection changed before execution.",
            retryable: false,
          },
        };
      }
      const failure = normalizeCliFailure(err);
      const status =
        failure.code === "permission-denied"
          ? 403
          : failure.code === "not-found"
            ? 404
            : failure.code === "conflict"
              ? 409
              : failure.code === "invalid"
                ? 400
                : 500;
      return { ok: false, status, error: failure };
    }
  }

  private async requireConnectedFounder(
    expectedEpoch?: number,
    deniedMessage = "Founder AI Chat requires connected Founder authority.",
  ): Promise<
    | {
        ok: true;
        actor: AgentSnapshot;
        binding: IdentityBinding;
        cli: AgentCLIAdapter;
        store: PrivateStore;
        settings: ConnectionSettings;
        epoch: number;
      }
    | { ok: false; status: number; error: CLIFailure }
  > {
    if (!this.connected || !this.cli || !this.binding || !this.actor) {
      return {
        ok: false,
        status: 403,
        error: { code: "permission-denied", message: deniedMessage, retryable: false },
      };
    }
    const refreshed = await this.refreshAuthoritativeActor(expectedEpoch);
    if (!refreshed.ok) {
      return {
        ok: false,
        status: refreshed.status === 400 ? 403 : refreshed.status,
        error:
          refreshed.error.code === "prerequisite"
            ? { code: "permission-denied", message: deniedMessage, retryable: false }
            : refreshed.error,
      };
    }
    if (!refreshed.actor.active || !refreshed.actor.founder) {
      return {
        ok: false,
        status: 403,
        error: { code: "permission-denied", message: deniedMessage, retryable: false },
      };
    }
    return refreshed;
  }

  private async checkChatMutationPolicy(
    mutation: Mutation,
    expectedEpoch: number,
  ): Promise<ChatPolicyDecision> {
    const auth = await this.requireConnectedFounder(
      expectedEpoch,
      "Founder AI Chat mutations require connected Founder authority.",
    );
    if (!auth.ok) {
      return { allowed: false, reason: auth.error.message };
    }
    const policy = checkWritePolicy(auth.actor, mutation);
    if (!policy.allowed) {
      return { allowed: false, reason: policy.reason ?? "Write policy denied." };
    }
    return { allowed: true, actor: auth.actor };
  }

  private async executeAuthorizedMutation(params: {
    mutation: Mutation;
    operationId?: string;
    draftKey?: string;
    requireFounder?: boolean;
    expectedEpoch?: number;
    onProposalPrepared?: (proposal: ProposalRecord) => void;
  }): Promise<AuthorizedMutationResult> {
    if (!this.connected || !this.cli || !this.binding || !this.actor || !this.mutationGate) {
      return {
        outcome: "denied",
        status: params.requireFounder ? 403 : 400,
        error: params.requireFounder
          ? {
              code: "permission-denied",
              message: "Founder AI Chat mutations require connected Founder authority.",
              retryable: false,
            }
          : {
              code: "prerequisite",
              message: "Connect to Foundation before publishing changes.",
              retryable: false,
            },
        snapshot: this.getConnectionSnapshot(),
      };
    }

    const targetEpoch = params.expectedEpoch ?? this.connectionEpoch;
    if (targetEpoch !== this.connectionEpoch) {
      return {
        outcome: "denied",
        status: 403,
        error: {
          code: "permission-denied",
          message: "Connection changed before execution.",
          retryable: false,
        },
        snapshot: this.getConnectionSnapshot(),
      };
    }

    const gate = this.mutationGate;
    const acquired = await gate.acquire();
    if (!acquired) {
      return {
        outcome: "denied",
        status: 403,
        error: {
          code: "permission-denied",
          message: "Connection changed before execution.",
          retryable: false,
        },
        snapshot: this.getConnectionSnapshot(),
      };
    }

    try {
      const refreshed = params.requireFounder
        ? await this.requireConnectedFounder(
            targetEpoch,
            "Founder AI Chat mutations require connected Founder authority.",
          )
        : await this.refreshAuthoritativeActor(targetEpoch);
      if (!refreshed.ok) {
        return {
          outcome: "denied",
          status: refreshed.status,
          error: refreshed.error,
          snapshot: this.getConnectionSnapshot(),
        };
      }

      const { actor, binding, cli, store, settings } = refreshed;
      const policy = checkWritePolicy(actor, params.mutation);
      if (!policy.allowed) {
        const snapshot = this.getConnectionSnapshot();
        if (this.isCurrentConnection(targetEpoch, cli)) {
          this.broadcastWs({ type: "connection_snapshot", snapshot });
        }
        return {
          outcome: "denied",
          status: policy.status ?? 403,
          error: {
            code: policy.code ?? "permission-denied",
            message: policy.reason ?? "Write policy denied.",
            retryable: false,
          },
          snapshot,
        };
      }

      const dispatchMutation = policy.resolvedMutation ?? params.mutation;
      if (params.operationId !== undefined) {
        try {
          validateOperationId(params.operationId);
        } catch (err) {
          return {
            outcome: "denied",
            status: 400,
            error: {
              code: "invalid",
              message: formatErrorMessage(err, "Invalid operationId."),
              retryable: false,
            },
            snapshot: this.getConnectionSnapshot(),
          };
        }
      }

      try {
        buildMutationArguments(dispatchMutation);
      } catch (err) {
        const failure = normalizeCliFailure(err);
        const code =
          failure.code === "permission-denied" || failure.code === "invalid"
            ? failure.code
            : "invalid";
        return {
          outcome: "denied",
          status: code === "permission-denied" ? 403 : 400,
          error: {
            code,
            message: failure.message,
            retryable: false,
          },
          snapshot: this.getConnectionSnapshot(),
        };
      }

      if (!this.isCurrentConnection(targetEpoch, cli)) {
        return {
          outcome: "denied",
          status: 403,
          error: {
            code: "permission-denied",
            message: "Connection changed before execution.",
            retryable: false,
          },
          snapshot: this.getConnectionSnapshot(),
        };
      }

      const opId = params.operationId || `ui_${crypto.randomUUID()}`;
      const existing = params.operationId
        ? store.listProposals(binding).find((p) => p.id === opId)
        : undefined;
      if (dispatchMutation.kind === "noteSet" && !existing) {
        const rawReason = asString(dispatchMutation.body?.reason) ?? "";
        if (validateNoteChangeReason(rawReason)) {
          return {
            outcome: "denied",
            status: 400,
            error: {
              code: "invalid",
              message: "notes change reason is empty, too long, or contains a NUL byte",
              retryable: false,
            },
            snapshot: this.getConnectionSnapshot(),
          };
        }
      }
      let finalMutation = dispatchMutation;
      if (
        finalMutation.kind === "taskChange" &&
        isRecurrenceTaskChangePayload(finalMutation.body)
      ) {
        if (
          typeof finalMutation.revision !== "number" ||
          !Number.isInteger(finalMutation.revision) ||
          finalMutation.revision < 1
        ) {
          return {
            outcome: "denied",
            status: 400,
            error: {
              code: "invalid",
              message: "Expected task revision is required before updating a recurring schedule.",
              retryable: false,
            },
            snapshot: this.getConnectionSnapshot(),
          };
        }
        try {
          const validated = validateRecurrenceChangeBody(finalMutation.body ?? {}, {
            skipIntlCheck: true,
          });
          finalMutation = {
            ...finalMutation,
            body: validated as unknown as Record<string, JSONValue>,
          };
        } catch (err) {
          const failure = err as Partial<CLIFailure>;
          return {
            outcome: "denied",
            status: 400,
            error: {
              code: failure.code ?? "invalid",
              message: failure.message ?? (err instanceof Error ? err.message : String(err)),
              retryable: false,
            },
            snapshot: this.getConnectionSnapshot(),
          };
        }
      }
      const now = Math.floor(Date.now() / 1000);
      const proposal: ProposalRecord = {
        id: opId,
        binding,
        settings,
        mutation: finalMutation,
        draftKey: params.draftKey,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        state: "sending",
        warnings: [],
      };
      store.saveProposal(proposal);
      params.onProposalPrepared?.(proposal);
      if (this.isCurrentConnection(targetEpoch, cli)) {
        this.broadcastWs({ type: "proposals_updated" });
      }

      try {
        const result = await cli.mutate(finalMutation, opId);
        proposal.state = "accepted";
        proposal.result = result.data;
        proposal.warnings = result.warnings;
        proposal.failure = undefined;
        proposal.updatedAt = Math.floor(Date.now() / 1000);
        store.saveProposal(proposal);
        if (params.draftKey) {
          store.deleteDraft(binding, params.draftKey);
        }
        // Refresh actor snapshot after mode/status change only if still on the originating connection
        if (
          (dispatchMutation.kind === "mode" || dispatchMutation.kind === "status") &&
          this.isCurrentConnection(targetEpoch, cli)
        ) {
          try {
            const fresh = await cli.query({ kind: "status" });
            if (this.isCurrentConnection(targetEpoch, cli)) {
              const nextActor = parseAgentSnapshot(fresh.data);
              if (
                !this.actor ||
                this.actor.id !== nextActor.id ||
                nextActor.revision >= this.actor.revision
              ) {
                this.actor = nextActor;
              }
            }
          } catch {
            // Keep previous actor snapshot if post-write refresh fails
          }
        }
        const snapshot = this.getConnectionSnapshot();
        if (this.isCurrentConnection(targetEpoch, cli)) {
          this.broadcastWs({ type: "connection_snapshot", snapshot });
          this.broadcastWs({ type: "proposals_updated" });
        }
        return { outcome: "accepted", response: result, proposal, snapshot };
      } catch (err) {
        const failure = normalizeCliFailure(err);
        const nextState = isOutcomeUnknown(failure) ? "uncertain" : "rejected";
        proposal.state = nextState;
        proposal.failure = failure;
        proposal.updatedAt = Math.floor(Date.now() / 1000);
        store.saveProposal(proposal);
        const snapshot = this.getConnectionSnapshot();
        if (this.isCurrentConnection(targetEpoch, cli)) {
          this.broadcastWs({ type: "connection_snapshot", snapshot });
          this.broadcastWs({ type: "proposals_updated" });
        }
        return { outcome: nextState, error: failure, proposal, snapshot };
      }
    } finally {
      gate.release();
    }
  }

  private async executeAuthorizedTerminalLaunch(
    rawBody: unknown,
    expectedEpoch?: number,
  ): Promise<
    | { ok: true; session: TerminalSessionInfo }
    | { ok: false; status: number; error: CLIFailure }
  > {
    if (!this.connected || !this.cli || !this.binding || !this.actor || !this.mutationGate) {
      return {
        ok: false,
        status: 400,
        error: {
          code: "prerequisite",
          message: "Connect to Foundation before opening a protected terminal.",
          retryable: false,
        },
      };
    }

    const targetEpoch = expectedEpoch ?? this.connectionEpoch;
    if (targetEpoch !== this.connectionEpoch) {
      return {
        ok: false,
        status: 403,
        error: {
          code: "permission-denied",
          message: "Connection changed before execution.",
          retryable: false,
        },
      };
    }

    const gate = this.mutationGate;
    const acquired = await gate.acquire();
    if (!acquired) {
      return {
        ok: false,
        status: 403,
        error: {
          code: "permission-denied",
          message: "Connection changed before execution.",
          retryable: false,
        },
      };
    }

    try {
      const refreshed = await this.refreshAuthoritativeActor(targetEpoch);
      if (!refreshed.ok) {
        return {
          ok: false,
          status: refreshed.status,
          error:
            refreshed.error.code === "prerequisite"
              ? {
                  code: "prerequisite",
                  message: "Connect to Foundation before opening a protected terminal.",
                  retryable: false,
                }
              : refreshed.error,
        };
      }

      const policy = checkTerminalLaunchPolicy(refreshed.actor, rawBody, {
        preview: this.preview,
      });
      if (!policy.allowed) {
        return {
          ok: false,
          status: policy.status,
          error: {
            code: policy.code,
            message: policy.reason,
            retryable: false,
          },
        };
      }

      if (!this.isCurrentConnection(targetEpoch, refreshed.cli)) {
        return {
          ok: false,
          status: 403,
          error: {
            code: "permission-denied",
            message: "Connection changed before execution.",
            retryable: false,
          },
        };
      }

      const executable = this.preview ? "agent-cli" : refreshed.settings.executable;
      const session = this.terminalManager.createSession({
        title: policy.title,
        executable,
        args: policy.args,
        preview: this.preview,
      });
      return { ok: true, session };
    } finally {
      gate.release();
    }
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const check = verifyLoopbackRequest(req);
    if (!check.ok) {
      res.statusCode = 403;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end(
        `Forbidden: Foundation is strictly accessible from localhost (127.0.0.1) only. (${check.reason})`,
      );
      return;
    }

    applyLoopbackHeaders(req, res);
    if (req.method === "OPTIONS") {
      res.statusCode = 204;
      res.end();
      return;
    }

    const url = new URL(req.url ?? "/", `http://127.0.0.1:${this.port || 4177}`);

    try {
      if (url.pathname.startsWith("/api/")) {
        await this.handleApi(req, res, url);
        return;
      }
      if (url.pathname.startsWith("/novnc/") && this.novncDir) {
        this.serveStaticFile(this.novncDir, url.pathname.slice("/novnc/".length), res);
        return;
      }
      if (this.embeddedAssets && this.embeddedAssets.size > 0) {
        const key = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
        const asset = this.embeddedAssets.get(key) ?? this.embeddedAssets.get("index.html");
        if (asset) {
          res.statusCode = 200;
          res.setHeader("Content-Type", asset.contentType);
          res.end(asset.content);
          return;
        }
      }
      if (this.staticDir) {
        const rel = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
        const full = path.resolve(this.staticDir, rel);
        if (full.startsWith(path.resolve(this.staticDir)) && fs.existsSync(full) && fs.statSync(full).isFile()) {
          this.serveStaticFile(this.staticDir, rel, res);
          return;
        }
        // SPA fallback to index.html
        this.serveStaticFile(this.staticDir, "index.html", res);
        return;
      }
      sendJson(res, 200, {
        service: "foundation-local-bridge",
        localhost_only: true,
        connection: this.getConnectionSnapshot(),
      });
    } catch (err) {
      const failure = normalizeCliFailure(err);
      const status =
        failure.code === "not-found"
          ? 404
          : failure.code === "permission-denied"
            ? 403
            : failure.code === "conflict"
              ? 409
              : failure.code === "invalid"
                ? 400
                : 500;
      sendJson(res, status, {
        ok: false,
        error: failure,
      });
    }
  }

  private serveStaticFile(root: string, relPath: string, res: ServerResponse): void {
    const resolvedRoot = path.resolve(root);
    const full = path.resolve(resolvedRoot, relPath);
    if (!full.startsWith(resolvedRoot) || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
      res.statusCode = 404;
      res.end("Not found");
      return;
    }
    const ext = path.extname(full).toLowerCase();
    res.statusCode = 200;
    res.setHeader("Content-Type", MIME_TYPES[ext] ?? "application/octet-stream");
    fs.createReadStream(full).pipe(res);
  }

  private async handleApi(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<void> {
    const p = url.pathname;
    const method = req.method ?? "GET";

    if (p === "/api/health" && method === "GET") {
      return sendJson(res, 200, { ok: true, localhost_only: true, snapshot: this.getConnectionSnapshot() });
    }

    if (p === "/api/connection" && method === "GET") {
      return sendJson(res, 200, { ok: true, snapshot: this.getConnectionSnapshot() });
    }

    if (p === "/api/discover-cli" && method === "GET") {
      const candidates = discoverInstalledCLIs();
      return sendJson(res, 200, {
        ok: true,
        candidates,
        recommended: candidates[0] ?? null,
      });
    }

    if (p === "/api/connect" && method === "POST") {
      const body = await readJsonBody<{ preview?: boolean; settings?: ConnectionSettings }>(req);
      const snapshot = await this.connect(body);
      return sendJson(res, 200, { ok: true, snapshot });
    }

    if (p === "/api/disconnect" && method === "POST") {
      const snapshot = await this.disconnect();
      return sendJson(res, 200, { ok: true, snapshot });
    }

    if (p === "/api/query" && method === "POST") {
      const rawQuery = await readJsonBody<unknown>(req);
      if (
        !rawQuery ||
        typeof rawQuery !== "object" ||
        Array.isArray(rawQuery) ||
        typeof (rawQuery as { kind?: unknown }).kind !== "string"
      ) {
        return sendJson(res, 400, {
          ok: false,
          error: {
            code: "invalid",
            message: "Query payload must be a JSON object with a query kind.",
            retryable: false,
          },
        });
      }
      const query = rawQuery as ReadQuery;
      // Offline guides work even before connect using Preview fallback
      if (!this.connected || !this.cli || !this.binding || !this.store) {
        if (query.kind === "guides" || query.kind === "guide" || query.kind === "doctor") {
          const offline = new PreviewCLIAdapter();
          const result = await offline.query(query);
          return sendJson(res, 200, { ok: true, response: result });
        }
        return sendJson(res, 400, {
          ok: false,
          error: { code: "prerequisite", message: "Not connected to Foundation.", retryable: false },
        });
      }
      const cli = this.cli;
      const binding = this.binding;
      const store = this.store;
      const epoch = this.connectionEpoch;
      const startedAt = Date.now();
      let result: CLIResponse;
      try {
        result = await cli.query(query);
      } catch (err) {
        const failure = normalizeCliFailure(err);
        if (query.kind !== "serverHistory" || !["transport", "unavailable", "timeout"].includes(failure.code)) {
          throw err;
        }
        const cached = store.cachedHistory(binding, query);
        if (!cached) throw err;
        result = cached;
      }
      if (!this.isCurrentConnection(epoch, cli)) {
        return sendJson(res, 403, {
          ok: false,
          error: {
            code: "permission-denied",
            message: "Connection changed before query completed.",
            retryable: false,
          },
        });
      }
      if (query.kind === "serverHistory" && !result.historyCachedAt) {
        store.saveHistory(binding, query, result.data, startedAt);
      }
      if (query.kind === "diagnostics" && query.id && binding) {
        store.saveDiagnosticsSnapshot(binding, query.id, result.data);
      }
      if (query.kind === "status") {
        try {
          this.applyActorSnapshot(parseAgentSnapshot(result.data));
        } catch {
          // Keep previous actor snapshot
        }
      }
      return sendJson(res, 200, { ok: true, response: result });
    }

    if (p === "/api/subscriptions" && method === "POST") {
      const body = await readJsonBody<{ queries: ReadQuery[] }>(req);
      if (this.cli) {
        await this.cli.setSubscriptions(body.queries ?? []);
      }
      return sendJson(res, 200, { ok: true });
    }

    if (p === "/api/mutate" && method === "POST") {
      if (!this.connected || !this.cli || !this.binding || !this.actor) {
        return sendJson(res, 400, {
          ok: false,
          error: { code: "prerequisite", message: "Connect to Foundation before publishing changes.", retryable: false },
          snapshot: this.getConnectionSnapshot(),
        });
      }
      const expectedEpoch = this.connectionEpoch;
      const rawBody = await readJsonBody<unknown>(req);
      if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        return sendJson(res, 400, {
          ok: false,
          error: {
            code: "invalid",
            message: "Mutation request body must be a JSON object.",
            retryable: false,
          },
          snapshot: this.getConnectionSnapshot(),
        });
      }
      const overrideKey = findBodyIdentityOverrideKey(rawBody);
      if (overrideKey) {
        return sendJson(res, 403, {
          ok: false,
          error: {
            code: "permission-denied",
            message: `Mutation request does not allow '${overrideKey}' overrides outside the connected account.`,
            retryable: false,
          },
          snapshot: this.getConnectionSnapshot(),
        });
      }
      const body = rawBody as {
        mutation?: unknown;
        operationId?: unknown;
        draftKey?: unknown;
      };
      if (body.operationId !== undefined && typeof body.operationId !== "string") {
        return sendJson(res, 400, {
          ok: false,
          error: {
            code: "invalid",
            message: "operationId must be a string.",
            retryable: false,
          },
          snapshot: this.getConnectionSnapshot(),
        });
      }
      if (body.draftKey !== undefined && typeof body.draftKey !== "string") {
        return sendJson(res, 400, {
          ok: false,
          error: {
            code: "invalid",
            message: "draftKey must be a string.",
            retryable: false,
          },
          snapshot: this.getConnectionSnapshot(),
        });
      }

      const resOutcome = await this.executeAuthorizedMutation({
        mutation: body.mutation as Mutation,
        operationId: body.operationId,
        draftKey: body.draftKey,
        expectedEpoch,
      });
      if (resOutcome.outcome === "denied") {
        return sendJson(res, resOutcome.status, {
          ok: false,
          error: resOutcome.error,
          snapshot: resOutcome.snapshot,
        });
      }
      if (resOutcome.outcome === "accepted") {
        return sendJson(res, 200, {
          ok: true,
          response: resOutcome.response,
          proposal: resOutcome.proposal,
          snapshot: resOutcome.snapshot,
        });
      }
      return sendJson(res, 400, {
        ok: false,
        error: resOutcome.error,
        proposal: resOutcome.proposal,
        snapshot: resOutcome.snapshot,
      });
    }

    if (p === "/api/proposals" && method === "GET") {
      if (!this.connected || !this.binding || !this.store) {
        return sendJson(res, 200, { ok: true, items: [] });
      }
      const items = this.store.listProposals(this.binding);
      return sendJson(res, 200, { ok: true, items });
    }

    if (p === "/api/diagnostics-cache" && method === "GET") {
      if (!this.connected || !this.binding || !this.store) {
        return sendJson(res, 200, { ok: true, items: [] });
      }
      const items = this.store.listDiagnosticsSnapshots(this.binding);
      return sendJson(res, 200, { ok: true, items });
    }

    if (p === "/api/drafts" && method === "GET") {
      const key = url.searchParams.get("key") ?? "";
      if (!this.binding || !key || !this.store) return sendJson(res, 200, { ok: true, draft: null });
      return sendJson(res, 200, { ok: true, draft: this.store.getDraft(this.binding, key) });
    }

    if (p === "/api/drafts" && method === "PUT") {
      const body = await readJsonBody<{ key: string; value: JSONValue }>(req);
      if (!this.binding || !this.store) {
        return sendJson(res, 400, {
          ok: false,
          error: {
            code: "prerequisite",
            message: "Connect to Foundation before saving a local draft.",
            retryable: false,
          },
        });
      }
      if (!body.key || !body.key.trim()) {
        return sendJson(res, 400, {
          ok: false,
          error: {
            code: "invalid",
            message: "Draft key is required.",
            retryable: false,
          },
        });
      }
      this.store.saveDraft(this.binding, body.key, body.value);
      return sendJson(res, 200, { ok: true });
    }

    if (p === "/api/drafts" && method === "DELETE") {
      const key = url.searchParams.get("key") ?? "";
      if (this.binding && key && this.store) {
        this.store.deleteDraft(this.binding, key);
      }
      return sendJson(res, 200, { ok: true });
    }

    if (p === "/api/saved-filters" && method === "GET") {
      const actorId = this.actor?.id ?? "guest";
      return sendJson(res, 200, {
        ok: true,
        items: this.store ? this.store.listSavedFilters(actorId) : [],
      });
    }

    if (p === "/api/saved-filters" && method === "PUT") {
      const body = await readJsonBody<{ items: SavedTaskFilter[] }>(req);
      const actorId = this.actor?.id ?? "guest";
      const store =
        this.store ??
        (this.store = this.options.initialPreview
          ? this.createPreviewStore()
          : new PrivateStore({ root: this.options.storeRoot, preview: false }));
      store.saveFilters(actorId, body.items ?? []);
      return sendJson(res, 200, { ok: true, items: body.items ?? [] });
    }

    // Founder AI Chat endpoints
    if (p === "/api/chat/providers" && method === "GET") {
      const preview = this.connected && this.preview;
      const cli = this.connected ? this.cli : null;
      const epoch = this.connectionEpoch;
      const providers = await discoverChatProviders(preview, cli);
      if (!preview && cli && !this.isCurrentConnection(epoch, cli)) {
        return sendJson(res, 200, { ok: true, providers: await discoverChatProviders(false, null) });
      }
      return sendJson(res, 200, { ok: true, providers });
    }

    if (p === "/api/chat/conversations" && method === "GET") {
      if (!this.connected || !this.binding || !this.actor?.founder || !this.store) {
        return sendJson(res, 200, { ok: true, items: [] });
      }
      const items = this.store.listChats(this.binding, this.settings);
      return sendJson(res, 200, { ok: true, items });
    }

    if (p === "/api/chat/conversations" && method === "POST") {
      const rawBody = await readJsonBody<unknown>(req);
      const body =
        rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
          ? (rawBody as { provider?: unknown; model?: unknown })
          : {};
      const auth = await this.requireConnectedFounder(
        undefined,
        "Founder AI Chat requires an authenticated Founder.",
      );
      if (!auth.ok) {
        return sendJson(res, auth.status, { ok: false, error: auth.error });
      }
      const defaultProvider: ChatProviderId = this.preview ? "copilot" : "local";
      const defaultModel = this.preview ? "claude-sonnet-4.5" : "";
      const provider: ChatProviderId = isChatProviderId(body.provider)
        ? body.provider
        : defaultProvider;
      const model = typeof body.model === "string" ? body.model : defaultModel;
      const now = Math.floor(Date.now() / 1000);
      const chat: ChatConversation = {
        id: `chat_${crypto.randomUUID()}`,
        title: "New chat",
        provider,
        model,
        modelPinned: false,
        createdAt: now,
        updatedAt: now,
        turns: [],
      };
      auth.store.saveChat(auth.binding, auth.settings, chat);
      return sendJson(res, 200, { ok: true, conversation: chat });
    }

    if (p.startsWith("/api/chat/conversations/") && method === "DELETE") {
      const auth = await this.requireConnectedFounder(
        undefined,
        "Founder AI Chat requires an authenticated Founder.",
      );
      if (!auth.ok) {
        return sendJson(res, auth.status, { ok: false, error: auth.error });
      }
      const id = decodeURIComponent(p.slice("/api/chat/conversations/".length));
      auth.store.deleteChat(auth.binding, auth.settings, id);
      return sendJson(res, 200, { ok: true });
    }

    if (p === "/api/chat/send" && method === "POST") {
      const rawBody = await readJsonBody<unknown>(req);
      if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        return sendJson(res, 400, {
          ok: false,
          error: {
            code: "invalid",
            message: "Chat send request body must be a JSON object.",
            retryable: false,
          },
        });
      }
      const body = rawBody as {
        conversationId?: unknown;
        prompt?: unknown;
        provider?: unknown;
        model?: unknown;
      };
      const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
      if (!prompt) {
        return sendJson(res, 400, {
          ok: false,
          error: {
            code: "invalid",
            message: "Prompt must be a non-empty string.",
            retryable: false,
          },
        });
      }
      if (body.conversationId !== undefined && typeof body.conversationId !== "string") {
        return sendJson(res, 400, {
          ok: false,
          error: {
            code: "invalid",
            message: "conversationId must be a string.",
            retryable: false,
          },
        });
      }
      if (body.model !== undefined && typeof body.model !== "string") {
        return sendJson(res, 400, {
          ok: false,
          error: {
            code: "invalid",
            message: "model must be a string.",
            retryable: false,
          },
        });
      }

      const auth = await this.requireConnectedFounder(
        undefined,
        "Founder AI Chat requires connected Founder authority.",
      );
      if (!auth.ok) {
        return sendJson(res, auth.status, { ok: false, error: auth.error });
      }
      const { binding, settings, actor, cli, store, epoch } = auth;
      const preview = this.preview;

      const readiness = await checkChatProviderReadiness({
        preview,
        cli,
        provider: body.provider,
        model: body.model,
      });
      if (!readiness.ok) {
        return sendJson(res, readiness.status, { ok: false, error: readiness.error });
      }
      if (!this.isCurrentConnection(epoch, cli)) {
        return sendJson(res, 403, {
          ok: false,
          error: {
            code: "permission-denied",
            message: "Connection changed before chat execution.",
            retryable: false,
          },
        });
      }

      const provider = readiness.provider.id;
      const model = readiness.model;
      const requestedConversationId =
        typeof body.conversationId === "string" ? body.conversationId.trim() : "";

      const existing = requestedConversationId
        ? store.listChats(binding, settings).find((c) => c.id === requestedConversationId)
        : undefined;
      const now = Math.floor(Date.now() / 1000);
      const conversation: ChatConversation = existing ?? {
        id: requestedConversationId || `chat_${crypto.randomUUID()}`,
        title: "New chat",
        provider,
        model,
        modelPinned: true,
        createdAt: now,
        updatedAt: now,
        turns: [],
      };
      conversation.provider = provider;
      conversation.model = model;
      store.saveChat(binding, settings, conversation);

      // Run asynchronously so pending confirmations stream immediately over WebSocket
      void this.chatService.executeTurn({
        conversation,
        prompt,
        provider,
        model,
        preview,
        actor,
        sessionEpoch: epoch,
        executeRead: async (query) => {
          if (!this.connected || this.connectionEpoch !== epoch || this.cli !== cli) {
            throw {
              code: "permission-denied",
              message: "Connection changed before read execution.",
              retryable: false,
            } satisfies CLIFailure;
          }
          return cli.query(query);
        },
        checkAuthority: async (): Promise<ChatPolicyDecision> => {
          const check = await this.requireConnectedFounder(
            epoch,
            "Founder AI Chat requires connected Founder authority.",
          );
          return check.ok
            ? { allowed: true, actor: check.actor }
            : { allowed: false, reason: check.error.message };
        },
        checkMutationPolicy: (mutation) => this.checkChatMutationPolicy(mutation, epoch),
        executeMutation: async (mutation, opts): Promise<ChatMutationExecutionOutcome> => {
          const resOutcome = await this.executeAuthorizedMutation({
            mutation,
            requireFounder: true,
            expectedEpoch: epoch,
            onProposalPrepared: opts?.onProposalPrepared,
          });
          if (resOutcome.outcome === "accepted") {
            return {
              outcome: "accepted",
              response: resOutcome.response,
              proposal: resOutcome.proposal,
            };
          }
          if (resOutcome.outcome === "denied") {
            return { outcome: "denied", error: resOutcome.error };
          }
          return {
            outcome: resOutcome.outcome,
            error: resOutcome.error,
            proposal: resOutcome.proposal,
          };
        },
        onUpdate: (updated) => {
          store.saveChat(binding, settings, updated);
          if (this.isCurrentConnection(epoch, cli)) {
            this.broadcastWs({ type: "chat_update", conversation: updated });
          }
        },
        onUiEffect: (effect) => {
          if (this.isCurrentConnection(epoch, cli)) {
            this.broadcastWs({ type: "chat_ui_effect", effect });
          }
        },
      });

      return sendJson(res, 202, { ok: true, conversation });
    }

    if (p === "/api/chat/confirm" && method === "POST") {
      const body = await readJsonBody<{ confirmationId: string; approved: boolean }>(req);
      const confirmationId = typeof body.confirmationId === "string" ? body.confirmationId : "";
      const approved = body.approved === true;
      const auth = await this.requireConnectedFounder(
        undefined,
        "Founder AI Chat confirmation requires connected Founder authority.",
      );
      if (!auth.ok) {
        if (confirmationId) {
          this.chatService.cancelPendingConfirmation(confirmationId, auth.error.message);
        }
        return sendJson(res, auth.status, { ok: false, error: auth.error });
      }
      if (approved && confirmationId) {
        const pending = this.chatService.getPendingConfirmation(
          confirmationId,
          auth.epoch,
        );
        if (pending?.action.type === "mutate" && pending.action.mutation) {
          const policy = checkWritePolicy(auth.actor, pending.action.mutation);
          if (!policy.allowed) {
            const reason = policy.reason ?? "Write policy denied.";
            this.chatService.cancelPendingConfirmation(confirmationId, reason);
            return sendJson(res, policy.status ?? 403, {
              ok: false,
              error: {
                code: policy.code ?? "permission-denied",
                message: reason,
                retryable: false,
              },
            });
          }
        }
      }
      const resolved = await this.chatService.resolveConfirmation(
        confirmationId,
        approved,
        auth.epoch,
      );
      return sendJson(res, 200, { ok: resolved });
    }

    // Protected terminal / VNC session management
    if (p === "/api/terminal/open" && method === "POST") {
      if (!this.connected || !this.cli || !this.binding || !this.actor) {
        return sendJson(res, 400, {
          ok: false,
          error: {
            code: "prerequisite",
            message: "Connect to Foundation before opening a protected terminal.",
            retryable: false,
          },
        });
      }
      const expectedEpoch = this.connectionEpoch;
      const body = await readJsonBody<unknown>(req);
      const launch = await this.executeAuthorizedTerminalLaunch(body, expectedEpoch);
      if (!launch.ok) {
        return sendJson(res, launch.status, { ok: false, error: launch.error });
      }
      return sendJson(res, 200, { ok: true, session: launch.session });
    }

    if (p === "/api/terminal/close" && method === "POST") {
      const body = await readJsonBody<unknown>(req);
      if (
        body &&
        typeof body === "object" &&
        !Array.isArray(body) &&
        typeof (body as { id?: unknown }).id === "string"
      ) {
        this.terminalManager.closeSession((body as { id: string }).id);
      }
      return sendJson(res, 200, { ok: true });
    }

    return sendJson(res, 404, {
      ok: false,
      error: { code: "not-found", message: `Unknown API route: ${p}`, retryable: false },
    });
  }
}
