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
  ConnectionSettings,
  ConnectionSnapshot,
  IdentityBinding,
  JSONValue,
  Mutation,
  ObservationEvent,
  ProposalRecord,
  ReadQuery,
} from "../shared/types.js";
import { asArray, asBool, asNumber, asObject, asString, isOutcomeUnknown } from "../shared/types.js";
import { checkWritePolicy } from "../shared/writePolicy.js";
import type { SavedTaskFilter } from "../shared/navigation.js";
import { applyLoopbackHeaders, verifyLoopbackRequest } from "./loopback.js";
import { LocalCLIAdapter, PreviewCLIAdapter, type AgentCLIAdapter } from "./cliClient.js";
import { PrivateStore } from "./privateStore.js";
import { discoverChatProviders, FounderChatService } from "./founderChatEngine.js";
import { TerminalManager } from "./terminalManager.js";
import { discoverInstalledCLIs, isValidExecutablePath, pickBestInstalledCLI } from "./cliDiscovery.js";
import { FileExportManager } from "./fileExport.js";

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
  const instance_id = asString(obj?.instance_id);
  const agent_id = asString(obj?.agent_id);
  const device_id = asString(obj?.device_id) || agent_id;
  const generation = asNumber(obj?.generation);
  if (!instance_id || !agent_id || !device_id || !generation || generation <= 0) {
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
      throw new Error("Request body exceeded 8 MiB limit.");
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  return (text ? JSON.parse(text) : {}) as T;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(payload));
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
  createCliAdapter?: (params: { preview: boolean; settings: ConnectionSettings }) => AgentCLIAdapter;
}

export class FoundationLocalServer {
  private readonly httpServer: http.Server;
  private readonly wss: WebSocketServer;
  private readonly clients = new Set<WebSocket>();
  private readonly chatService = new FounderChatService();
  private readonly terminalManager = new TerminalManager();
  private readonly fileExports = new FileExportManager();

  private store: PrivateStore;
  private cli: AgentCLIAdapter | null = null;
  private unsubObserver: (() => void) | null = null;
  private connected = false;
  private preview = false;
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
    this.store = new PrivateStore({ root: options.storeRoot, preview: false });
    this.settings = this.store.getSettings();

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

  public async stop(): Promise<void> {
    await this.disconnect();
    this.terminalManager.closeAll();
    for (const ws of this.clients) {
      ws.close();
    }
    this.clients.clear();
    await new Promise<void>((resolve) => this.httpServer.close(() => resolve()));
  }

  public getConnectionSnapshot(): ConnectionSnapshot {
    const proposals = this.binding ? this.store.listProposals(this.binding) : [];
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
    const preview = params.preview === true;
    this.preview = preview;
    if (params.settings && !preview) {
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
    } else if (!preview && !isValidExecutablePath(this.settings.executable)) {
      const discovered = pickBestInstalledCLI();
      if (discovered) {
        this.settings = {
          executable: discovered.executable,
          configuration: discovered.configuration,
        };
      }
    }

    this.store = preview
      ? new PrivateStore({ preview: true })
      : new PrivateStore({ root: this.options.storeRoot, preview: false });

    const adapter: AgentCLIAdapter = this.options.createCliAdapter
      ? this.options.createCliAdapter({ preview, settings: this.settings })
      : preview
        ? new PreviewCLIAdapter()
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

      this.cli = adapter;
      this.version = versionRes.data;
      this.binding = binding;
      this.actor = actor;
      this.availableCommands = commands;
      this.connected = true;

      this.unsubObserver = adapter.onObservation((event: ObservationEvent) => {
        if (event.type === "snapshot" && event.query.kind === "status") {
          try {
            const nextActor = parseAgentSnapshot(event.response.data);
            const changed =
              !this.actor ||
              this.actor.mode !== nextActor.mode ||
              this.actor.revision !== nextActor.revision ||
              this.actor.active !== nextActor.active;
            this.actor = nextActor;
            if (changed) {
              this.broadcastWs({ type: "connection_snapshot", snapshot: this.getConnectionSnapshot() });
            }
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
      this.connected = false;
      this.cli = null;
      throw err;
    }
  }

  public async disconnect(): Promise<ConnectionSnapshot> {
    this.fileExports.cleanupAll();
    if (this.unsubObserver) {
      this.unsubObserver();
      this.unsubObserver = null;
    }
    if (this.cli) {
      await this.cli.close();
      this.cli = null;
    }
    this.connected = false;
    this.binding = undefined;
    this.actor = undefined;
    this.version = undefined;
    this.availableCommands = [];
    const snapshot = this.getConnectionSnapshot();
    this.broadcastWs({ type: "connection_snapshot", snapshot });
    return snapshot;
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
      if (res.writableEnded || res.destroyed) return;
      const failure = err as Partial<CLIFailure>;
      const status =
        failure?.code === "not-found"
          ? 404
          : failure?.code === "permission-denied"
            ? 403
            : failure?.code === "conflict"
              ? 409
              : failure?.code === "integrity"
                ? 422
                : failure?.code === "invalid" || failure?.code === "prerequisite" || failure?.code === "cancelled"
                  ? 400
                  : 500;
      sendJson(res, status, {
        ok: false,
        error: {
          code: failure?.code ?? "internal",
          message: failure?.message ?? (err instanceof Error ? err.message : String(err)),
          retryable: failure?.retryable ?? false,
        },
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
      const query = await readJsonBody<ReadQuery>(req);
      // Offline guides work even before connect using Preview fallback
      if (!this.cli) {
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
      const result = await this.cli.query(query);
      if (query.kind === "diagnostics" && query.id && this.binding) {
        this.store.saveDiagnosticsSnapshot(this.binding, query.id, result.data);
      }
      if (query.kind === "status") {
        try {
          this.actor = parseAgentSnapshot(result.data);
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
      if (!this.cli || !this.binding || !this.actor) {
        return sendJson(res, 400, {
          ok: false,
          error: { code: "prerequisite", message: "Connect to Foundation before publishing changes.", retryable: false },
        });
      }
      const body = await readJsonBody<{
        mutation: Mutation;
        operationId?: string;
        draftKey?: string;
      }>(req);

      // Re-validate authoritative actor status before write
      const statusRes = await this.cli.query({ kind: "status" });
      this.actor = parseAgentSnapshot(statusRes.data);
      const policy = checkWritePolicy(this.actor, body.mutation);
      if (!policy.allowed) {
        return sendJson(res, 403, {
          ok: false,
          error: { code: "permission-denied", message: policy.reason ?? "Write policy denied.", retryable: false },
        });
      }

      const opId = body.operationId || `ui_${crypto.randomUUID()}`;
      const now = Math.floor(Date.now() / 1000);
      const proposal: ProposalRecord = {
        id: opId,
        binding: this.binding,
        settings: this.settings,
        mutation: body.mutation,
        draftKey: body.draftKey,
        createdAt: now,
        updatedAt: now,
        state: "sending",
        warnings: [],
      };
      this.store.saveProposal(proposal);

      try {
        const result = await this.cli.mutate(body.mutation, opId);
        proposal.state = "accepted";
        proposal.result = result.data;
        proposal.warnings = result.warnings;
        proposal.updatedAt = Math.floor(Date.now() / 1000);
        this.store.saveProposal(proposal);
        if (body.draftKey) {
          this.store.deleteDraft(this.binding, body.draftKey);
        }
        // Refresh actor snapshot after mode/status change
        if (body.mutation.kind === "mode" || body.mutation.kind === "status") {
          const fresh = await this.cli.query({ kind: "status" });
          this.actor = parseAgentSnapshot(fresh.data);
        }
        const snapshot = this.getConnectionSnapshot();
        this.broadcastWs({ type: "connection_snapshot", snapshot });
        return sendJson(res, 200, { ok: true, response: result, proposal, snapshot });
      } catch (err) {
        const failure: CLIFailure = {
          code: (err as CLIFailure)?.code ?? "internal",
          message: (err as CLIFailure)?.message ?? (err instanceof Error ? err.message : String(err)),
          retryable: (err as CLIFailure)?.retryable ?? false,
        };
        proposal.state = isOutcomeUnknown(failure) ? "uncertain" : "rejected";
        proposal.failure = failure;
        proposal.updatedAt = Math.floor(Date.now() / 1000);
        this.store.saveProposal(proposal);
        const snapshot = this.getConnectionSnapshot();
        this.broadcastWs({ type: "connection_snapshot", snapshot });
        return sendJson(res, 400, { ok: false, error: failure, proposal, snapshot });
      }
    }

    if (p === "/api/proposals" && method === "GET") {
      const items = this.store.listProposals(this.binding);
      return sendJson(res, 200, { ok: true, items });
    }

    if (p === "/api/diagnostics-cache" && method === "GET") {
      return sendJson(res, 200, { ok: true, items: this.store.listDiagnosticsSnapshots() });
    }

    if (p === "/api/drafts" && method === "GET") {
      const key = url.searchParams.get("key") ?? "";
      if (!this.binding || !key) return sendJson(res, 200, { ok: true, draft: null });
      return sendJson(res, 200, { ok: true, draft: this.store.getDraft(this.binding, key) });
    }

    if (p === "/api/drafts" && method === "PUT") {
      const body = await readJsonBody<{ key: string; value: JSONValue }>(req);
      if (this.binding && body.key) {
        this.store.saveDraft(this.binding, body.key, body.value);
      }
      return sendJson(res, 200, { ok: true });
    }

    if (p === "/api/drafts" && method === "DELETE") {
      const key = url.searchParams.get("key") ?? "";
      if (this.binding && key) {
        this.store.deleteDraft(this.binding, key);
      }
      return sendJson(res, 200, { ok: true });
    }

    if (p === "/api/saved-filters" && method === "GET") {
      const actorId = this.actor?.id ?? "guest";
      return sendJson(res, 200, { ok: true, items: this.store.listSavedFilters(actorId) });
    }

    if (p === "/api/saved-filters" && method === "PUT") {
      const body = await readJsonBody<{ items: SavedTaskFilter[] }>(req);
      const actorId = this.actor?.id ?? "guest";
      this.store.saveFilters(actorId, body.items ?? []);
      return sendJson(res, 200, { ok: true, items: body.items ?? [] });
    }

    // Founder AI Chat endpoints
    if (p === "/api/chat/providers" && method === "GET") {
      const providers = await discoverChatProviders(this.preview || !this.connected, this.cli);
      return sendJson(res, 200, { ok: true, providers });
    }

    if (p === "/api/chat/conversations" && method === "GET") {
      if (!this.binding) return sendJson(res, 200, { ok: true, items: [] });
      const items = this.store.listChats(this.binding, this.settings);
      return sendJson(res, 200, { ok: true, items });
    }

    if (p === "/api/chat/conversations" && method === "POST") {
      if (!this.binding || !this.actor?.founder) {
        return sendJson(res, 403, {
          ok: false,
          error: { code: "permission-denied", message: "Founder AI Chat requires an authenticated Founder.", retryable: false },
        });
      }
      const body = await readJsonBody<{ provider?: ChatProviderId; model?: string }>(req);
      const now = Math.floor(Date.now() / 1000);
      const chat: ChatConversation = {
        id: `chat_${crypto.randomUUID()}`,
        title: "New chat",
        provider: body.provider ?? "copilot",
        model: body.model ?? "claude-sonnet-4.5",
        modelPinned: false,
        createdAt: now,
        updatedAt: now,
        turns: [],
      };
      this.store.saveChat(this.binding, this.settings, chat);
      return sendJson(res, 200, { ok: true, conversation: chat });
    }

    if (p.startsWith("/api/chat/conversations/") && method === "DELETE") {
      const id = decodeURIComponent(p.slice("/api/chat/conversations/".length));
      if (this.binding) {
        this.store.deleteChat(this.binding, this.settings, id);
      }
      return sendJson(res, 200, { ok: true });
    }

    if (p === "/api/chat/send" && method === "POST") {
      if (!this.cli || !this.binding || !this.actor?.founder) {
        return sendJson(res, 403, {
          ok: false,
          error: { code: "permission-denied", message: "Founder AI Chat requires connected Founder authority.", retryable: false },
        });
      }
      const body = await readJsonBody<{
        conversationId: string;
        prompt: string;
        provider: ChatProviderId;
        model: string;
      }>(req);
      const existing = this.store
        .listChats(this.binding, this.settings)
        .find((c) => c.id === body.conversationId);
      const now = Math.floor(Date.now() / 1000);
      const conversation: ChatConversation = existing ?? {
        id: body.conversationId || `chat_${crypto.randomUUID()}`,
        title: "New chat",
        provider: body.provider,
        model: body.model,
        modelPinned: true,
        createdAt: now,
        updatedAt: now,
        turns: [],
      };
      conversation.provider = body.provider;
      conversation.model = body.model;
      this.store.saveChat(this.binding, this.settings, conversation);

      const binding = this.binding;
      const settings = this.settings;
      const actor = this.actor;
      const cli = this.cli;
      const preview = this.preview;

      // Run asynchronously so pending confirmations stream immediately over WebSocket
      void this.chatService.executeTurn({
        conversation,
        prompt: body.prompt,
        provider: body.provider,
        model: body.model,
        preview,
        actor,
        cli,
        onUpdate: (updated) => {
          this.store.saveChat(binding, settings, updated);
          this.broadcastWs({ type: "chat_update", conversation: updated });
        },
        onUiEffect: (effect) => {
          this.broadcastWs({ type: "chat_ui_effect", effect });
        },
      });

      return sendJson(res, 202, { ok: true, conversation });
    }

    if (p === "/api/chat/confirm" && method === "POST") {
      const body = await readJsonBody<{ confirmationId: string; approved: boolean }>(req);
      const resolved = await this.chatService.resolveConfirmation(
        body.confirmationId,
        body.approved === true,
      );
      return sendJson(res, 200, { ok: resolved });
    }

    // Verified file download & export endpoints
    const exportPrepareMatch = /^\/api\/files\/([^/]+)\/export\/prepare$/.exec(p);
    if (exportPrepareMatch && method === "POST") {
      if (!this.cli || !this.binding || !this.actor) {
        return sendJson(res, 400, {
          ok: false,
          error: { code: "prerequisite", message: "Connect to Foundation before exporting files.", retryable: false },
        });
      }
      const fileId = decodeURIComponent(exportPrepareMatch[1]);
      await readJsonBody<Record<string, unknown>>(req).catch(() => ({}));
      const statusRes = await this.cli.query({ kind: "status" });
      this.actor = parseAgentSnapshot(statusRes.data);
      const policy = checkWritePolicy(this.actor, { kind: "fileDownloaded", target: fileId });
      if (!policy.allowed) {
        return sendJson(res, 403, {
          ok: false,
          error: { code: "permission-denied", message: policy.reason ?? "Export denied by policy.", retryable: false },
        });
      }
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      const onClose = () => {
        if (!res.writableEnded) controller.abort();
      };
      req.on("aborted", onAbort);
      res.on("close", onClose);
      req.socket?.on("close", onClose);
      try {
        const prepared = await this.fileExports.prepareExport({
          cli: this.cli,
          store: this.store,
          binding: this.binding,
          actor: this.actor,
          fileId,
          signal: controller.signal,
        });
        if (res.writableEnded || res.destroyed) return;
        return sendJson(res, 200, { ok: true, ...prepared });
      } finally {
        req.off("aborted", onAbort);
        res.off("close", onClose);
        req.socket?.off("close", onClose);
      }
    }

    const exportDirectMatch = /^\/api\/files\/([^/]+)\/export$/.exec(p);
    if (exportDirectMatch && method === "POST") {
      if (!this.cli || !this.binding || !this.actor) {
        return sendJson(res, 400, {
          ok: false,
          error: { code: "prerequisite", message: "Connect to Foundation before exporting files.", retryable: false },
        });
      }
      const fileId = decodeURIComponent(exportDirectMatch[1]);
      const body = await readJsonBody<{ destinationPath?: string; operationId?: string }>(req);
      if (!body.destinationPath) {
        return sendJson(res, 400, {
          ok: false,
          error: { code: "invalid", message: "destinationPath is required for direct file export.", retryable: false },
        });
      }
      const statusRes = await this.cli.query({ kind: "status" });
      this.actor = parseAgentSnapshot(statusRes.data);
      const policy = checkWritePolicy(this.actor, { kind: "fileDownloaded", target: fileId });
      if (!policy.allowed) {
        return sendJson(res, 403, {
          ok: false,
          error: { code: "permission-denied", message: policy.reason ?? "Export denied by policy.", retryable: false },
        });
      }
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      const onClose = () => {
        if (!res.writableEnded) controller.abort();
      };
      req.on("aborted", onAbort);
      res.on("close", onClose);
      req.socket?.on("close", onClose);
      try {
        const exported = await this.fileExports.exportToPath({
          cli: this.cli,
          store: this.store,
          binding: this.binding,
          settings: this.settings,
          fileId,
          destinationPath: body.destinationPath,
          operationId: body.operationId,
          signal: controller.signal,
        });
        const snapshot = this.getConnectionSnapshot();
        this.broadcastWs({ type: "connection_snapshot", snapshot });
        if (res.writableEnded || res.destroyed) return;
        return sendJson(res, 200, { ok: true, ...exported, snapshot });
      } finally {
        req.off("aborted", onAbort);
        res.off("close", onClose);
        req.socket?.off("close", onClose);
      }
    }

    const exportBytesMatch = /^\/api\/files\/export\/([^/]+)\/bytes$/.exec(p);
    if (exportBytesMatch && method === "GET") {
      if (!this.cli || !this.binding || !this.actor) {
        return sendJson(res, 400, {
          ok: false,
          error: { code: "prerequisite", message: "Connect to Foundation before downloading files.", retryable: false },
        });
      }
      const exportId = decodeURIComponent(exportBytesMatch[1]);
      this.fileExports.streamStagedBytes({
        exportId,
        binding: this.binding,
        actor: this.actor,
        res,
      });
      return;
    }

    const exportCommitMatch = /^\/api\/files\/export\/([^/]+)\/commit$/.exec(p);
    if (exportCommitMatch && method === "POST") {
      if (!this.cli || !this.binding || !this.actor) {
        return sendJson(res, 400, {
          ok: false,
          error: { code: "prerequisite", message: "Connect to Foundation before acknowledging downloads.", retryable: false },
        });
      }
      const exportId = decodeURIComponent(exportCommitMatch[1]);
      const body = await readJsonBody<{ operationId?: string }>(req).catch(() => ({} as { operationId?: string }));
      const statusRes = await this.cli.query({ kind: "status" });
      this.actor = parseAgentSnapshot(statusRes.data);
      const policy = checkWritePolicy(this.actor, { kind: "fileDownloaded", target: exportId });
      if (!policy.allowed) {
        return sendJson(res, 403, {
          ok: false,
          error: { code: "permission-denied", message: policy.reason ?? "Download receipt denied by policy.", retryable: false },
        });
      }
      const committed = await this.fileExports.commitExport({
        exportId,
        cli: this.cli,
        store: this.store,
        binding: this.binding,
        actor: this.actor,
        settings: this.settings,
        operationId: body.operationId,
      });
      const snapshot = this.getConnectionSnapshot();
      this.broadcastWs({ type: "connection_snapshot", snapshot });
      return sendJson(res, 200, { ok: true, ...committed, snapshot });
    }

    const exportCancelMatch = /^\/api\/files\/export\/([^/]+)\/cancel$/.exec(p);
    if (exportCancelMatch && method === "POST") {
      const exportId = decodeURIComponent(exportCancelMatch[1]);
      await readJsonBody<Record<string, unknown>>(req).catch(() => ({}));
      const cancelled = this.fileExports.cancelExport(exportId);
      return sendJson(res, 200, { ok: true, cancelled });
    }

    // Protected terminal / VNC session management
    if (p === "/api/terminal/open" && method === "POST") {
      const body = await readJsonBody<{ title: string; args: string[] }>(req);
      const executable = this.preview ? "agent-cli" : this.settings.executable;
      const info = this.terminalManager.createSession({
        title: body.title || "Protected Terminal",
        executable,
        args: body.args ?? [],
        preview: this.preview || !this.connected,
      });
      return sendJson(res, 200, { ok: true, session: info });
    }

    if (p === "/api/terminal/close" && method === "POST") {
      const body = await readJsonBody<{ id: string }>(req);
      this.terminalManager.closeSession(body.id);
      return sendJson(res, 200, { ok: true });
    }

    return sendJson(res, 404, {
      ok: false,
      error: { code: "not-found", message: `Unknown API route: ${p}`, retryable: false },
    });
  }
}
