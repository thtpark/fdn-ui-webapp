// @vitest-environment node
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FoundationLocalServer } from "../server/appServer";
import type { AgentCLIAdapter } from "../server/cliClient";
import { FounderChatService } from "../server/founderChatEngine";
import type {
  ChatConversation,
  ChatProviderOption,
  CLIFailure,
  CLIResponse,
  IdentityBinding,
  JSONObject,
  JSONValue,
  Mutation,
  ObservationEvent,
  ProposalRecord,
  ReadQuery,
} from "../shared/types";
import { formatErrorMessage } from "../shared/types";

const FOUNDER_ID = "agent_11111111111111111111111111111111";
const WORKER_ID = "agent_22222222222222222222222222222222";
const PREVIEW_MARKERS = [
  "task_5555",
  "project_4444",
  "@{Atlas}",
  "@{Ember}",
  "Verify Linux Electron .deb package",
  "Mira (Founder)",
];

interface ProviderFixtureResponse {
  data?: JSONValue;
  error?: unknown;
}

class FixtureCLIAdapter implements AgentCLIAdapter {
  public readonly queries: ReadQuery[] = [];
  public readonly mutations: Array<{ mutation: Mutation; operationId: string }> = [];
  private listeners = new Set<(event: ObservationEvent) => void>();

  constructor(
    private readonly options: {
      binding?: IdentityBinding;
      providers?: Partial<Record<string, ProviderFixtureResponse>>;
      tasks?: JSONObject[];
      agents?: JSONObject[];
      projects?: JSONObject[];
      onQuery?: (q: ReadQuery) => Promise<CLIResponse | undefined> | CLIResponse | undefined;
      onMutate?: (m: Mutation, operationId: string) => Promise<CLIResponse>;
    } = {},
  ) {}

  private get binding(): IdentityBinding {
    return (
      this.options.binding ?? {
        instance_id: "inst_chat_isolation_01",
        agent_id: FOUNDER_ID,
        device_id: "dev_chat_isolation_01",
        generation: 1,
      }
    );
  }

  public clearLogs(): void {
    this.queries.length = 0;
    this.mutations.length = 0;
  }

  public async query(q: ReadQuery): Promise<CLIResponse> {
    this.queries.push(q);
    if (this.options.onQuery) {
      const custom = await this.options.onQuery(q);
      if (custom) return custom;
    }
    switch (q.kind) {
      case "version":
        return { data: { api_version: 2, schema_version: 2, version: "0.3.99" }, warnings: [] };
      case "help":
        return { data: { commands: ["task", "agent", "status", "provider"] }, warnings: [] };
      case "identity":
        return { data: this.binding as unknown as JSONObject, warnings: [] };
      case "status":
        return {
          data: {
            agent: {
              id: FOUNDER_ID,
              name: "SimFounder",
              mode: "manual",
              revision: 1,
              founder: true,
              active: true,
            },
          },
          warnings: [],
        };
      case "provider": {
        const providerId = q.id ?? "";
        const configured = this.options.providers?.[providerId];
        if (configured?.error !== undefined) {
          throw configured.error;
        }
        if (configured?.data !== undefined) {
          return { data: configured.data, warnings: [] };
        }
        throw {
          code: "prerequisite",
          message: `Provider '${providerId}' is not installed or configured.`,
          retryable: false,
        } satisfies CLIFailure;
      }
      case "tasks":
        return { data: { items: this.options.tasks ?? [] }, warnings: [] };
      case "agents":
        return {
          data: {
            items: this.options.agents ?? [
              { id: FOUNDER_ID, name: "SimFounder", mode: "manual", active: true, founder: true },
              { id: WORKER_ID, name: "SimWorker", mode: "ai", active: true, founder: false },
            ],
          },
          warnings: [],
        };
      case "projects":
        return { data: { items: this.options.projects ?? [] }, warnings: [] };
      default:
        return { data: { items: [] }, warnings: [] };
    }
  }

  public async mutate(mutation: Mutation, operationId: string): Promise<CLIResponse> {
    this.mutations.push({ mutation, operationId });
    if (this.options.onMutate) {
      return this.options.onMutate(mutation, operationId);
    }
    return {
      data: { id: `res_${operationId}`, kind: mutation.kind },
      operation_id: operationId,
      warnings: [],
    };
  }

  public async setSubscriptions(): Promise<void> {}

  public onObservation(listener: (event: ObservationEvent) => void): () => void {
    this.listeners.add(listener);
    listener({ type: "connection", live: true });
    return () => this.listeners.delete(listener);
  }

  public async close(): Promise<void> {
    this.listeners.clear();
  }
}

interface StubOllamaRequest {
  model: string;
  messages: Array<{ role: string; content: string }>;
}

async function startStubOllamaServer(
  handler: (
    req: StubOllamaRequest,
    callIndex: number,
  ) => { status?: number; body: unknown },
): Promise<{
  url: string;
  requests: StubOllamaRequest[];
  close: () => Promise<void>;
}> {
  const requests: StubOllamaRequest[] = [];
  const server = http.createServer((req, res) => {
    if (req.url !== "/api/chat" || req.method !== "POST") {
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "Not found" }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as StubOllamaRequest;
      const callIndex = requests.length;
      requests.push(parsed);
      const reply = handler(parsed, callIndex);
      res.statusCode = reply.status ?? 200;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify(reply.body));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function waitForCondition<T>(
  check: () => Promise<T | undefined | false>,
  timeoutMs = 5000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("Timed out waiting for condition.");
}

function assertNoPreviewLeakage(text: string): void {
  for (const marker of PREVIEW_MARKERS) {
    expect(text).not.toContain(marker);
  }
}

describe("Founder Chat preview isolation, connected readiness, fixture grounding, and error settling", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  async function startServer(options: {
    adapter?: FixtureCLIAdapter;
    chatService?: FounderChatService;
    initialPreview?: boolean;
  }) {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "fdn-chat-iso-"));
    const server = new FoundationLocalServer({
      port: 0,
      storeRoot: tmpRoot,
      initialPreview: options.initialPreview,
      createCliAdapter: options.adapter ? () => options.adapter! : undefined,
      chatService: options.chatService,
    });
    const started = await server.start();
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    const get = async <T>(p: string): Promise<{ status: number; data: T }> => {
      const res = await fetch(`${started.url}${p}`);
      return { status: res.status, data: (await res.json()) as T };
    };

    const post = async <T>(p: string, body: unknown): Promise<{ status: number; data: T }> => {
      const res = await fetch(`${started.url}${p}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: (await res.json()) as T };
    };

    return { url: started.url, server, get, post };
  }

  it("records P1 as the highest existing rank on preview chat tasks", async () => {
    const ctx = await startServer({ initialPreview: true });
    const sent = await ctx.post("/api/chat/send", {
      conversationId: "",
      prompt: "Create task: P1 check the release",
      provider: "copilot",
      model: "claude-sonnet-4.5",
    });
    expect(sent.status).toBe(202);
    const task = await waitForCondition(async () => {
      const tasks = await ctx.post<{ response: { data: { items: JSONObject[] } } }>("/api/query", { kind: "tasks" });
      return tasks.data.response.data.items.find((t) => t.title === "P1 check the release");
    });
    expect(task.priority).toBe(4);
  });

  it("never leaks preview providers while disconnected or after disconnecting from preview mode", async () => {
    const adapter = new FixtureCLIAdapter({
      providers: {
        local: {
          error: {
            code: "prerequisite",
            message: "Local Ollama is not initialized.",
            retryable: false,
          } satisfies CLIFailure,
        },
      },
    });
    const ctx = await startServer({ adapter });

    // Before connecting: must NOT return preview providers
    const before = await ctx.get<{ ok: boolean; providers: ChatProviderOption[] }>("/api/chat/providers");
    expect(before.status).toBe(200);
    expect(before.data.providers.every((p) => !p.ready && p.models.length === 0)).toBe(true);
    expect(before.data.providers.find((p) => p.id === "copilot")?.chatSupported).toBe(false);
    expect(before.data.providers.find((p) => p.id === "local")?.chatSupported).toBe(true);

    // Connect to preview mode -> preview providers become ready
    const previewConn = await ctx.post<{ ok: boolean; snapshot: { connected: boolean; preview: boolean } }>(
      "/api/connect",
      { preview: true },
    );
    expect(previewConn.status).toBe(200);
    expect(previewConn.data.snapshot.preview).toBe(true);
    const inPreview = await ctx.get<{ ok: boolean; providers: ChatProviderOption[] }>("/api/chat/providers");
    expect(inPreview.data.providers.find((p) => p.id === "copilot")?.ready).toBe(true);

    // Disconnect -> preview resets to false and preview providers vanish immediately
    const disc = await ctx.post<{ ok: boolean; snapshot: { connected: boolean; preview: boolean } }>(
      "/api/disconnect",
      {},
    );
    expect(disc.status).toBe(200);
    expect(disc.data.snapshot.connected).toBe(false);
    expect(disc.data.snapshot.preview).toBe(false);
    const afterDisc = await ctx.get<{ ok: boolean; providers: ChatProviderOption[] }>("/api/chat/providers");
    expect(afterDisc.data.providers.every((p) => !p.ready && p.models.length === 0)).toBe(true);

    // Switch from preview directly into connected mode -> queries connected CLI stub, never preview
    await ctx.post("/api/connect", { preview: true });
    const conn = await ctx.post<{ ok: boolean; snapshot: { connected: boolean; preview: boolean } }>(
      "/api/connect",
      { preview: false, settings: { executable: "/usr/bin/agent-cli", configuration: "" } },
    );
    expect(conn.status).toBe(200);
    expect(conn.data.snapshot.connected).toBe(true);
    expect(conn.data.snapshot.preview).toBe(false);
    const afterConn = await ctx.get<{ ok: boolean; providers: ChatProviderOption[] }>("/api/chat/providers");
    expect(afterConn.data.providers.every((p) => !p.ready)).toBe(true);
    expect(afterConn.data.providers.find((p) => p.id === "local")?.statusText).toContain(
      "Local Ollama is not initialized.",
    );
  });

  it("blocks direct connected requests for unavailable local and unsupported providers with zero preview actions, workspace queries, or writes", async () => {
    const ollama = await startStubOllamaServer(() => ({
      body: { message: { content: JSON.stringify({ reply: "should not run", actions: [], done: true }) } },
    }));
    cleanups.push(ollama.close);

    const adapter = new FixtureCLIAdapter({
      providers: {
        copilot: {
          data: {
            provider: "copilot",
            version: "1.14.0",
            path: "/usr/local/bin/copilot",
            authentication: "authenticated",
            models: ["claude-sonnet-4.5"],
          },
        },
        codex: {
          data: {
            provider: "codex",
            version: "0.18.0",
            path: "/usr/local/bin/codex",
            authentication: "credentials-present-unverified",
            models: ["gpt-5.3-codex"],
          },
        },
        antigravity: {
          data: {
            provider: "antigravity",
            version: "0.4.0",
            path: "/usr/local/bin/antigravity",
            authentication: "authenticated",
            models: ["gemini-2.5-pro"],
          },
        },
        local: {
          error: {
            code: "prerequisite",
            message: "Ollama is not running on 127.0.0.1:11434.",
            retryable: false,
          } satisfies CLIFailure,
        },
      },
    });

    const ctx = await startServer({
      adapter,
      chatService: new FounderChatService({ ollamaBaseUrl: ollama.url }),
    });
    await ctx.post("/api/connect", {
      preview: false,
      settings: { executable: "/usr/bin/agent-cli", configuration: "" },
    });

    // Connected provider discovery marks CLI-authenticated unsupported providers as not chat-ready
    const discovered = await ctx.get<{ ok: boolean; providers: ChatProviderOption[] }>("/api/chat/providers");
    expect(discovered.status).toBe(200);
    for (const id of ["copilot", "codex", "antigravity"] as const) {
      const opt = discovered.data.providers.find((p) => p.id === id);
      expect(opt?.authenticated).toBe(true);
      expect(opt?.chatSupported).toBe(false);
      expect(opt?.ready).toBe(false);
      expect(opt?.statusText).toMatch(/Not supported in connected Founder Chat/i);
    }
    const localOpt = discovered.data.providers.find((p) => p.id === "local");
    expect(localOpt?.chatSupported).toBe(true);
    expect(localOpt?.ready).toBe(false);
    expect(localOpt?.statusText).toContain("Ollama is not running on 127.0.0.1:11434.");
    expect(localOpt?.statusText).not.toContain("[object Object]");

    // 1. Direct send for unsupported providers (including prompts that used to trigger preview writes)
    adapter.clearLogs();
    for (const [provider, model, prompt] of [
      ["copilot", "claude-sonnet-4.5", "Create task: Verify Linux Electron .deb package"],
      ["codex", "gpt-5.3-codex", "Summarize awaiting-verification tasks and active agents"],
      ["antigravity", "gemini-2.5-pro", "Delete temp files (test destructive Founder confirmation)"],
      ["openai", "gpt-5", "Check credit usage across agents this month"],
    ] as const) {
      const res = await ctx.post<{ ok: boolean; error?: CLIFailure }>("/api/chat/send", {
        conversationId: "",
        prompt,
        provider,
        model,
      });
      expect(res.status).toBe(400);
      expect(res.data.ok).toBe(false);
      expect(res.data.error?.code).toBe(provider === "openai" ? "invalid" : "prerequisite");
      expect(res.data.error?.message).toBeTruthy();
      expect(res.data.error?.message).not.toContain("[object Object]");
      assertNoPreviewLeakage(JSON.stringify(res.data));
    }

    // Unsupported provider requests must fail before any workspace query or provider status call
    expect(adapter.queries.filter((q) => q.kind !== "status")).toEqual([]);
    expect(adapter.mutations).toEqual([]);
    expect(ollama.requests).toEqual([]);

    // 2. Direct send for unavailable connected local provider
    adapter.clearLogs();
    const localRes = await ctx.post<{ ok: boolean; error?: CLIFailure }>("/api/chat/send", {
      conversationId: "",
      prompt: "Create task: Verify Linux Electron .deb package",
      provider: "local",
      model: "qwen3.8:27b-q8_0",
    });
    expect(localRes.status).toBe(400);
    expect(localRes.data.ok).toBe(false);
    expect(localRes.data.error?.code).toBe("prerequisite");
    expect(localRes.data.error?.message).toContain("Ollama is not running on 127.0.0.1:11434.");
    expect(localRes.data.error?.message).not.toContain("[object Object]");

    // Only status (authoritative actor check) + provider/local readiness check should run — zero workspace reads or writes
    expect(adapter.queries.filter((q) => q.kind !== "status" && q.kind !== "provider")).toEqual([]);
    expect(adapter.mutations).toEqual([]);
    expect(ollama.requests).toEqual([]);

    const chatsRes = await ctx.get<{ ok: boolean; items: ChatConversation[] }>("/api/chat/conversations");
    expect(chatsRes.data.items).toEqual([]);
    const proposalsRes = await ctx.get<{ ok: boolean; items: ProposalRecord[] }>("/api/proposals");
    expect(proposalsRes.data.items).toEqual([]);

    // 3. Binary path alone with unknown authentication and empty models must NOT mark local ready
    const uninitializedLocalAdapter = new FixtureCLIAdapter({
      providers: {
        local: {
          data: {
            provider: "local",
            path: "/usr/bin/ollama",
            authentication: "unknown",
            models: [],
          },
        },
      },
    });
    const ctxUninit = await startServer({
      adapter: uninitializedLocalAdapter,
      chatService: new FounderChatService({ ollamaBaseUrl: ollama.url }),
    });
    await ctxUninit.post("/api/connect", {
      preview: false,
      settings: { executable: "/usr/bin/agent-cli", configuration: "" },
    });
    const uninitProviders = await ctxUninit.get<{ ok: boolean; providers: ChatProviderOption[] }>(
      "/api/chat/providers",
    );
    const uninitLocal = uninitProviders.data.providers.find((p) => p.id === "local");
    expect(uninitLocal?.authenticated).toBe(false);
    expect(uninitLocal?.ready).toBe(false);
    expect(uninitLocal?.models).toEqual([]);

    uninitializedLocalAdapter.clearLogs();
    const uninitSend = await ctxUninit.post<{ ok: boolean; error?: CLIFailure }>("/api/chat/send", {
      conversationId: "",
      prompt: "Summarize awaiting-verification tasks and active agents",
      provider: "local",
      model: "",
    });
    expect(uninitSend.status).toBe(400);
    expect(uninitSend.data.error?.code).toBe("prerequisite");
    expect(
      uninitializedLocalAdapter.queries.filter((q) => q.kind !== "status" && q.kind !== "provider"),
    ).toEqual([]);
    expect(uninitializedLocalAdapter.mutations).toEqual([]);
    expect(ollama.requests).toEqual([]);
  });

  it("rejects connected local send when requested model is unavailable", async () => {
    const ollama = await startStubOllamaServer(() => ({
      body: { message: { content: JSON.stringify({ reply: "should not run", actions: [], done: true }) } },
    }));
    cleanups.push(ollama.close);

    const adapter = new FixtureCLIAdapter({
      providers: {
        local: {
          data: {
            provider: "local",
            authentication: "authenticated",
            models: ["qwen-fixture:latest"],
          },
        },
      },
    });
    const ctx = await startServer({
      adapter,
      chatService: new FounderChatService({ ollamaBaseUrl: ollama.url }),
    });
    await ctx.post("/api/connect", {
      preview: false,
      settings: { executable: "/usr/bin/agent-cli", configuration: "" },
    });

    adapter.clearLogs();
    const badModelRes = await ctx.post<{ ok: boolean; error?: CLIFailure }>("/api/chat/send", {
      conversationId: "",
      prompt: "List tasks",
      provider: "local",
      model: "claude-sonnet-4.5",
    });
    expect(badModelRes.status).toBe(400);
    expect(badModelRes.data.error?.code).toBe("invalid");
    expect(badModelRes.data.error?.message).toContain("qwen-fixture:latest");
    expect(adapter.queries.filter((q) => q.kind !== "status" && q.kind !== "provider")).toEqual([]);
    expect(ollama.requests).toEqual([]);
  });

  it("grounds connected local responses in actual fixture data including zero tasks and populated tasks", async () => {
    const ollama = await startStubOllamaServer((req, callIndex) => {
      if (callIndex % 2 === 0) {
        return {
          body: {
            message: {
              content: JSON.stringify({
                reply: "",
                done: false,
                actions: [
                  { type: "read", summary: "List tasks", query: { kind: "tasks", limit: 50 } },
                  { type: "read", summary: "List agents", query: { kind: "agents" } },
                ],
              }),
            },
          },
        };
      }
      const lastUser = req.messages[req.messages.length - 1]?.content ?? "{}";
      const obs = JSON.parse(lastUser) as {
        type: string;
        results: Array<{
          type: string;
          summary: string;
          count?: number;
          data?: { items?: Array<{ id: string; title?: string; name?: string }> };
        }>;
      };
      const tasksObs = obs.results.find((r) => r.summary === "List tasks");
      const agentsObs = obs.results.find((r) => r.summary === "List agents");
      const tasks = tasksObs?.data?.items ?? [];
      const agents = agentsObs?.data?.items ?? [];
      const agentNames = agents.map((a) => a.name).join(", ");
      const reply =
        tasks.length === 0
          ? `Found 0 tasks in this workspace. Active agents: ${agentNames}.`
          : `Found ${tasks.length} task(s): ${tasks.map((t) => `${t.id} (${t.title})`).join(", ")}. Active agents: ${agentNames}.`;
      return {
        body: {
          message: {
            content: JSON.stringify({ reply, actions: [], done: true }),
          },
        },
      };
    });
    cleanups.push(ollama.close);

    // 1. Zero-task fixture
    const emptyTasksAdapter = new FixtureCLIAdapter({
      providers: {
        local: {
          data: {
            provider: "local",
            authentication: "authenticated",
            models: ["qwen-fixture:latest"],
          },
        },
      },
      tasks: [],
      agents: [
        { id: FOUNDER_ID, name: "SimFounder", mode: "manual", active: true, founder: true },
        { id: WORKER_ID, name: "SimWorker", mode: "ai", active: true, founder: false },
      ],
    });
    const ctxEmpty = await startServer({
      adapter: emptyTasksAdapter,
      chatService: new FounderChatService({ ollamaBaseUrl: ollama.url }),
    });
    await ctxEmpty.post("/api/connect", {
      preview: false,
      settings: { executable: "/usr/bin/agent-cli", configuration: "" },
    });

    const sendEmpty = await ctxEmpty.post<{ ok: boolean; conversation: ChatConversation }>("/api/chat/send", {
      conversationId: "",
      prompt: "Summarize awaiting-verification tasks and active agents",
      provider: "local",
      model: "qwen-fixture:latest",
    });
    expect(sendEmpty.status).toBe(202);

    const settledEmpty = await waitForCondition(async () => {
      const list = await ctxEmpty.get<{ ok: boolean; items: ChatConversation[] }>("/api/chat/conversations");
      const conv = list.data.items.find((c) => c.id === sendEmpty.data.conversation.id);
      const t = conv?.turns[0];
      return t && t.state !== "running" ? t : undefined;
    });
    expect(settledEmpty.state).toBe("completed");
    expect(settledEmpty.error).toBeUndefined();
    expect(settledEmpty.actions).toHaveLength(2);
    expect(settledEmpty.actions.every((a) => a.state === "completed")).toBe(true);
    expect(settledEmpty.actions[0].result).toBe("Loaded 0 tasks record(s).");
    expect(settledEmpty.actions[1].result).toBe("Loaded 2 agents record(s).");
    expect(settledEmpty.reply).toContain("Found 0 tasks in this workspace.");
    expect(settledEmpty.reply).toContain("SimFounder, SimWorker");
    assertNoPreviewLeakage(settledEmpty.reply);
    expect(emptyTasksAdapter.mutations).toEqual([]);

    // 2. Populated fixture
    const populatedAdapter = new FixtureCLIAdapter({
      providers: {
        local: {
          data: {
            provider: "local",
            authentication: "authenticated",
            models: ["qwen-fixture:latest"],
          },
        },
      },
      tasks: [{ id: "task_real_9001", title: "Audit local chat isolation", status: "in-progress" }],
      agents: [{ id: FOUNDER_ID, name: "SimFounder", mode: "manual", active: true, founder: true }],
    });
    const ctxPopulated = await startServer({
      adapter: populatedAdapter,
      chatService: new FounderChatService({ ollamaBaseUrl: ollama.url }),
    });
    await ctxPopulated.post("/api/connect", {
      preview: false,
      settings: { executable: "/usr/bin/agent-cli", configuration: "" },
    });

    const sendPop = await ctxPopulated.post<{ ok: boolean; conversation: ChatConversation }>("/api/chat/send", {
      conversationId: "",
      prompt: "Summarize tasks and active agents",
      provider: "local",
      model: "qwen-fixture:latest",
    });
    expect(sendPop.status).toBe(202);

    const settledPop = await waitForCondition(async () => {
      const list = await ctxPopulated.get<{ ok: boolean; items: ChatConversation[] }>("/api/chat/conversations");
      const conv = list.data.items.find((c) => c.id === sendPop.data.conversation.id);
      const t = conv?.turns[0];
      return t && t.state !== "running" ? t : undefined;
    });
    expect(settledPop.state).toBe("completed");
    expect(settledPop.reply).toContain("task_real_9001");
    expect(settledPop.reply).toContain("Audit local chat isolation");
    expect(settledPop.reply).toContain("SimFounder");
    assertNoPreviewLeakage(settledPop.reply);
  });

  it("consumes completed read results before accepting a pre-read reply for done:true, omitted done, and round-limit paths", async () => {
    const scenarios: Array<{
      name: string;
      firstRoundPayload: Record<string, unknown>;
      alwaysRepeatRead?: boolean;
      expectedCalls: number;
      expectedReply: string;
    }> = [
      {
        name: "done:true with pre-read 7-task guess",
        firstRoundPayload: {
          reply: "There are 7 tasks waiting in this workspace.",
          done: true,
          actions: [{ type: "read", summary: "List tasks", query: { kind: "tasks", limit: 50 } }],
        },
        expectedCalls: 2,
        expectedReply: "Found 0 tasks in this workspace.",
      },
      {
        name: "omitted done with pre-read 7-task guess",
        firstRoundPayload: {
          reply: "There are 7 tasks waiting in this workspace.",
          actions: [{ type: "read", summary: "List tasks", query: { kind: "tasks", limit: 50 } }],
        },
        expectedCalls: 2,
        expectedReply: "Found 0 tasks in this workspace.",
      },
      {
        name: "round-limit fallback when every round emits reads and a pre-read guess",
        firstRoundPayload: {
          reply: "There are 7 tasks waiting in this workspace.",
          done: true,
          actions: [{ type: "read", summary: "List tasks", query: { kind: "tasks", limit: 50 } }],
        },
        alwaysRepeatRead: true,
        expectedCalls: 4,
        expectedReply: "Loaded 0 tasks record(s).",
      },
    ];

    for (const scenario of scenarios) {
      const ollama = await startStubOllamaServer((req, callIndex) => {
        if (callIndex === 0 || scenario.alwaysRepeatRead) {
          return {
            body: {
              message: {
                content: JSON.stringify(scenario.firstRoundPayload),
              },
            },
          };
        }
        const lastUser = req.messages[req.messages.length - 1]?.content ?? "{}";
        const obs = JSON.parse(lastUser) as {
          type: string;
          results: Array<{ type: string; summary: string; count?: number; data?: { items?: unknown[] } }>;
        };
        expect(obs.type).toBe("action_results");
        const tasksObs = obs.results.find((r) => r.summary === "List tasks");
        const count = tasksObs?.data?.items?.length ?? -1;
        return {
          body: {
            message: {
              content: JSON.stringify({
                reply: `Found ${count} tasks in this workspace.`,
                actions: [],
                done: true,
              }),
            },
          },
        };
      });
      cleanups.push(ollama.close);

      const adapter = new FixtureCLIAdapter({
        providers: {
          local: {
            data: {
              provider: "local",
              authentication: "authenticated",
              models: ["qwen-fixture:latest"],
            },
          },
        },
        tasks: [],
      });
      const ctx = await startServer({
        adapter,
        chatService: new FounderChatService({ ollamaBaseUrl: ollama.url }),
      });
      await ctx.post("/api/connect", {
        preview: false,
        settings: { executable: "/usr/bin/agent-cli", configuration: "" },
      });

      const send = await ctx.post<{ ok: boolean; conversation: ChatConversation }>("/api/chat/send", {
        conversationId: "",
        prompt: `Summarize tasks (${scenario.name})`,
        provider: "local",
        model: "qwen-fixture:latest",
      });
      expect(send.status).toBe(202);

      const settled = await waitForCondition(async () => {
        const list = await ctx.get<{ ok: boolean; items: ChatConversation[] }>("/api/chat/conversations");
        const conv = list.data.items.find((c) => c.id === send.data.conversation.id);
        const t = conv?.turns[0];
        return t && t.state !== "running" ? t : undefined;
      });

      expect(settled.state).toBe("completed");
      expect(settled.error).toBeUndefined();
      expect(ollama.requests).toHaveLength(scenario.expectedCalls);
      expect(settled.actions.length).toBeGreaterThanOrEqual(1);
      expect(settled.actions.every((a) => a.state === "completed")).toBe(true);
      expect(settled.actions[0].result).toBe("Loaded 0 tasks record(s).");
      expect(settled.reply).toContain(scenario.expectedReply);
      expect(settled.reply).not.toContain("7 tasks");
      assertNoPreviewLeakage(settled.reply);
      expect(adapter.mutations).toEqual([]);
    }
  });

  it("stops further action batches and model rounds after an uncertain write and retains one proposal with an unresolved turn", async () => {
    const repeatedMutationAction = {
      type: "mutate" as const,
      summary: "Create follow-up task",
      mutation: {
        kind: "taskCreate" as const,
        body: {
          title: "Verify uncertain write halt",
          project_id: "project_real_01",
          description: "Must dispatch once and never auto-retry.",
          acceptance_criteria: "Single retained proposal",
        },
      },
    };

    // 1. Multi-round stub would repeat the exact same taskCreate on round 2 if called again
    {
      const ollama = await startStubOllamaServer((_req, callIndex) => ({
        body: {
          message: {
            content: JSON.stringify({
              reply: callIndex === 0 ? "Creating the task now." : "Retried creating the task.",
              done: false,
              actions: [repeatedMutationAction],
            }),
          },
        },
      }));
      cleanups.push(ollama.close);

      const adapter = new FixtureCLIAdapter({
        providers: {
          local: {
            data: {
              provider: "local",
              authentication: "authenticated",
              models: ["qwen-fixture:latest"],
            },
          },
        },
        onMutate: async () => {
          throw {
            code: "unavailable",
            message: "Backend acknowledgement lost after dispatch.",
            retryable: true,
          } satisfies CLIFailure;
        },
      });
      const ctx = await startServer({
        adapter,
        chatService: new FounderChatService({ ollamaBaseUrl: ollama.url }),
      });
      await ctx.post("/api/connect", {
        preview: false,
        settings: { executable: "/usr/bin/agent-cli", configuration: "" },
      });

      const send = await ctx.post<{ ok: boolean; conversation: ChatConversation }>("/api/chat/send", {
        conversationId: "",
        prompt: "Create a follow-up task",
        provider: "local",
        model: "qwen-fixture:latest",
      });
      expect(send.status).toBe(202);

      const settled = await waitForCondition(async () => {
        const list = await ctx.get<{ ok: boolean; items: ChatConversation[] }>("/api/chat/conversations");
        const conv = list.data.items.find((c) => c.id === send.data.conversation.id);
        const t = conv?.turns[0];
        return t && t.state !== "running" ? t : undefined;
      });

      // Exactly one model call, one dispatch, one uncertain card, one retained proposal, unresolved turn state
      expect(ollama.requests).toHaveLength(1);
      expect(adapter.mutations).toHaveLength(1);
      expect(settled.state).toBe("uncertain");
      expect(settled.completedAt).toBeUndefined();
      expect(settled.actions).toHaveLength(1);
      expect(settled.actions[0].state).toBe("uncertain");
      expect(settled.actions[0].operationId).toBe(adapter.mutations[0].operationId);
      expect(settled.actions[0].operationId).toMatch(/^ui_/);
      expect(settled.reply).not.toContain("Creating the task now.");
      expect(settled.reply).not.toContain("Retried creating the task.");
      expect(settled.reply).toContain(adapter.mutations[0].operationId);
      expect(settled.reply).toContain("Backend acknowledgement lost after dispatch.");
      expect(settled.reply).not.toContain("[object Object]");

      const proposals = await ctx.get<{ ok: boolean; items: ProposalRecord[] }>("/api/proposals");
      expect(proposals.data.items).toHaveLength(1);
      expect(proposals.data.items[0].id).toBe(adapter.mutations[0].operationId);
      expect(proposals.data.items[0].state).toBe("uncertain");
      expect(proposals.data.items[0].failure?.code).toBe("unavailable");

      const conn = await ctx.get<{ ok: boolean; snapshot: { unresolvedCount: number } }>("/api/connection");
      expect(conn.data.snapshot.unresolvedCount).toBe(1);
    }

    // 2. Same-batch halt: a second action queued after an uncertain write in the same batch must not run
    {
      const ollama = await startStubOllamaServer(() => ({
        body: {
          message: {
            content: JSON.stringify({
              reply: "Created both tasks.",
              done: true,
              actions: [
                repeatedMutationAction,
                {
                  type: "mutate",
                  summary: "Second task that must not run after uncertainty",
                  mutation: {
                    kind: "taskCreate",
                    body: {
                      title: "Must never dispatch",
                      project_id: "project_real_01",
                    },
                  },
                },
              ],
            }),
          },
        },
      }));
      cleanups.push(ollama.close);

      const adapter = new FixtureCLIAdapter({
        providers: {
          local: {
            data: {
              provider: "local",
              authentication: "authenticated",
              models: ["qwen-fixture:latest"],
            },
          },
        },
        onMutate: async () => {
          throw {
            code: "unavailable",
            message: "Stream closed before confirmation.",
            retryable: true,
          } satisfies CLIFailure;
        },
      });
      const ctx = await startServer({
        adapter,
        chatService: new FounderChatService({ ollamaBaseUrl: ollama.url }),
      });
      await ctx.post("/api/connect", {
        preview: false,
        settings: { executable: "/usr/bin/agent-cli", configuration: "" },
      });

      const send = await ctx.post<{ ok: boolean; conversation: ChatConversation }>("/api/chat/send", {
        conversationId: "",
        prompt: "Create two tasks",
        provider: "local",
        model: "qwen-fixture:latest",
      });
      expect(send.status).toBe(202);

      const settled = await waitForCondition(async () => {
        const list = await ctx.get<{ ok: boolean; items: ChatConversation[] }>("/api/chat/conversations");
        const conv = list.data.items.find((c) => c.id === send.data.conversation.id);
        const t = conv?.turns[0];
        return t && t.state !== "running" ? t : undefined;
      });

      expect(ollama.requests).toHaveLength(1);
      expect(adapter.mutations).toHaveLength(1);
      expect(settled.state).toBe("uncertain");
      expect(settled.actions).toHaveLength(1);
      expect(settled.actions[0].state).toBe("uncertain");
      expect(settled.reply).not.toContain("Created both tasks.");
      const proposals = await ctx.get<{ ok: boolean; items: ProposalRecord[] }>("/api/proposals");
      expect(proposals.data.items).toHaveLength(1);
      expect(proposals.data.items[0].id).toBe(adapter.mutations[0].operationId);
    }
  });

  it("keeps preview planning functional in preview mode while still blocking unready preview providers", async () => {
    const ctx = await startServer({ initialPreview: true });

    // Unready preview provider (antigravity) must still be rejected
    const unreadyRes = await ctx.post<{ ok: boolean; error?: CLIFailure }>("/api/chat/send", {
      conversationId: "",
      prompt: "Summarize awaiting-verification tasks and active agents",
      provider: "antigravity",
      model: "",
    });
    expect(unreadyRes.status).toBe(400);
    expect(unreadyRes.data.error?.code).toBe("prerequisite");

    // Ready preview provider (copilot) executes preview plan and completes cleanly
    const sendPreview = await ctx.post<{ ok: boolean; conversation: ChatConversation }>("/api/chat/send", {
      conversationId: "",
      prompt: "Summarize awaiting-verification tasks and active agents",
      provider: "copilot",
      model: "claude-sonnet-4.5",
    });
    expect(sendPreview.status).toBe(202);

    const settled = await waitForCondition(async () => {
      const list = await ctx.get<{ ok: boolean; items: ChatConversation[] }>("/api/chat/conversations");
      const conv = list.data.items.find((c) => c.id === sendPreview.data.conversation.id);
      const t = conv?.turns[0];
      return t && t.state !== "running" ? t : undefined;
    });
    expect(settled.state).toBe("completed");
    expect(settled.actions.length).toBeGreaterThan(0);
    expect(settled.actions.every((a) => a.state === "completed")).toBe(true);
    expect(settled.reply).toContain("@task_5555");
  });

  it("formats structured errors cleanly and never leaves [object Object] or stuck running action cards", async () => {
    // Unit verification of formatErrorMessage on structured error shapes
    expect(formatErrorMessage({ code: "prerequisite", message: "Daemon stopped" })).toBe("Daemon stopped");
    expect(formatErrorMessage({ error: { message: "Nested failure detail" } })).toBe("Nested failure detail");
    expect(formatErrorMessage({ detail: "Scoped detail" })).toBe("Scoped detail");
    expect(formatErrorMessage({ code: "unavailable" })).toBe("Request failed (unavailable).");
    expect(formatErrorMessage(new Error("[object Object]"), "Fallback error.")).toBe("Fallback error.");
    expect(formatErrorMessage({}, "Fallback error.")).toBe("Fallback error.");

    // 1. Ollama fails with structured HTTP 500 JSON on round 2 after round 1 read action
    const ollamaFailing = await startStubOllamaServer((_req, callIndex) => {
      if (callIndex === 0) {
        return {
          body: {
            message: {
              content: JSON.stringify({
                reply: "",
                done: false,
                actions: [{ type: "read", summary: "List tasks", query: { kind: "tasks", limit: 10 } }],
              }),
            },
          },
        };
      }
      return {
        status: 500,
        body: { error: { message: "Model runner crashed with OOM" } },
      };
    });
    cleanups.push(ollamaFailing.close);

    const adapter = new FixtureCLIAdapter({
      providers: {
        local: {
          data: {
            provider: "local",
            authentication: "authenticated",
            models: ["qwen-fixture:latest"],
          },
        },
      },
      onQuery: (q) => {
        if (q.kind === "tasks") {
          throw {
            code: "permission-denied",
            detail: "Read scope denied for workspace tasks",
            retryable: false,
          };
        }
        return undefined;
      },
    });

    const ctx = await startServer({
      adapter,
      chatService: new FounderChatService({ ollamaBaseUrl: ollamaFailing.url }),
    });
    await ctx.post("/api/connect", {
      preview: false,
      settings: { executable: "/usr/bin/agent-cli", configuration: "" },
    });

    const sendRes = await ctx.post<{ ok: boolean; conversation: ChatConversation }>("/api/chat/send", {
      conversationId: "",
      prompt: "Inspect tasks",
      provider: "local",
      model: "qwen-fixture:latest",
    });
    expect(sendRes.status).toBe(202);

    const failedTurn = await waitForCondition(async () => {
      const list = await ctx.get<{ ok: boolean; items: ChatConversation[] }>("/api/chat/conversations");
      const conv = list.data.items.find((c) => c.id === sendRes.data.conversation.id);
      const t = conv?.turns[0];
      return t && t.state !== "running" ? t : undefined;
    });
    expect(failedTurn.state).toBe("failed");
    expect(failedTurn.error).toContain("Model runner crashed with OOM");
    expect(failedTurn.error).not.toContain("[object Object]");
    expect(failedTurn.actions).toHaveLength(1);
    expect(failedTurn.actions[0].state).toBe("failed");
    expect(failedTurn.actions[0].result).toBe("Read scope denied for workspace tasks");
    expect(failedTurn.actions.some((a) => a.state === "running")).toBe(false);

    // 2. Uncaught structured error thrown mid-action settles the running action card to failed (never stuck running)
    const chatServiceMidThrow = new FounderChatService({
      planner: () => ({
        reply: "Creating task",
        actions: [
          {
            type: "mutate",
            summary: "Create task",
            mutation: {
              kind: "taskCreate",
              body: { title: "Mid-action failure check", project_id: "project_1" },
            },
          },
        ],
      }),
    });
    const conv: ChatConversation = {
      id: "chat_mid_throw",
      title: "Mid throw",
      provider: "local",
      model: "qwen-fixture:latest",
      modelPinned: true,
      createdAt: 1798000000,
      updatedAt: 1798000000,
      turns: [],
    };
    const midTurn = await chatServiceMidThrow.executeTurn({
      conversation: conv,
      prompt: "Create task",
      provider: "local",
      model: "qwen-fixture:latest",
      preview: false,
      actor: {
        raw: { id: FOUNDER_ID, name: "SimFounder", mode: "manual", founder: true, active: true },
        id: FOUNDER_ID,
        name: "SimFounder",
        mode: "manual",
        revision: 1,
        founder: true,
        active: true,
      },
      sessionEpoch: 1,
      executeRead: async () => ({ data: { items: [] }, warnings: [] }),
      checkAuthority: async () => ({
        allowed: true,
        actor: {
          raw: { id: FOUNDER_ID, name: "SimFounder", mode: "manual", founder: true, active: true },
          id: FOUNDER_ID,
          name: "SimFounder",
          mode: "manual",
          revision: 1,
          founder: true,
          active: true,
        },
      }),
      checkMutationPolicy: async () => ({
        allowed: true,
        actor: {
          raw: { id: FOUNDER_ID, name: "SimFounder", mode: "manual", founder: true, active: true },
          id: FOUNDER_ID,
          name: "SimFounder",
          mode: "manual",
          revision: 1,
          founder: true,
          active: true,
        },
      }),
      executeMutation: async () => {
        throw { error: { message: "Local daemon restarted mid-request" } };
      },
      onUpdate: () => {},
      onUiEffect: () => {},
    });
    expect(midTurn.state).toBe("failed");
    expect(midTurn.error).toBe("Local daemon restarted mid-request");
    expect(midTurn.actions).toHaveLength(1);
    expect(midTurn.actions[0].state).toBe("failed");
    expect(midTurn.actions[0].detail).toBe("Local daemon restarted mid-request");
    expect(JSON.stringify(midTurn)).not.toContain("[object Object]");

    // 3. Non-loopback Ollama base URL is refused cleanly
    const nonLoopbackService = new FounderChatService({
      ollamaBaseUrl: "http://192.0.2.55:11434",
    });
    const nonLoopbackTurn = await nonLoopbackService.executeTurn({
      conversation: { ...conv, id: "chat_non_loopback", turns: [] },
      prompt: "Inspect tasks",
      provider: "local",
      model: "qwen-fixture:latest",
      preview: false,
      actor: {
        raw: { id: FOUNDER_ID, name: "SimFounder", mode: "manual", founder: true, active: true },
        id: FOUNDER_ID,
        name: "SimFounder",
        mode: "manual",
        revision: 1,
        founder: true,
        active: true,
      },
      sessionEpoch: 1,
      executeRead: async () => ({ data: { items: [] }, warnings: [] }),
      checkAuthority: async () => ({ allowed: false, reason: "n/a" }),
      checkMutationPolicy: async () => ({ allowed: false, reason: "n/a" }),
      executeMutation: async () => ({
        outcome: "denied",
        error: { code: "permission-denied", message: "n/a", retryable: false },
      }),
      onUpdate: () => {},
      onUiEffect: () => {},
    });
    expect(nonLoopbackTurn.state).toBe("failed");
    expect(nonLoopbackTurn.error).toMatch(/loopback/i);
    expect(nonLoopbackTurn.error).not.toContain("[object Object]");
  });
});
