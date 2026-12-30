import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import NodeWebSocket from "ws";
import { FoundationLocalServer } from "../server/appServer";
import type { AgentCLIAdapter } from "../server/cliClient";
import { FounderChatService } from "../server/founderChatEngine";
import type {
  ChatConversation,
  ChatProviderOption,
  CLIFailure,
  CLIResponse,
  ConnectionSnapshot,
  IdentityBinding,
  JSONObject,
  Mutation,
  ObservationEvent,
  ReadQuery,
} from "../shared/types";
import { App } from "../src/App";

const FOUNDER_ID = "agent_11111111111111111111111111111111";

function makeSnapshot(overrides?: Partial<ConnectionSnapshot>): ConnectionSnapshot {
  return {
    connected: true,
    preview: false,
    settings: { executable: "/usr/bin/agent-cli", configuration: "" },
    availableCommands: ["task", "agent", "provider"],
    unresolvedCount: 0,
    binding: {
      instance_id: overrides?.preview ? "inst_preview" : "inst_connected_01",
      agent_id: FOUNDER_ID,
      device_id: "dev_ui_iso_01",
      generation: 1,
    },
    actor: {
      raw: {
        id: FOUNDER_ID,
        name: "SimFounder",
        mode: "manual",
        founder: true,
        active: true,
      },
      id: FOUNDER_ID,
      name: "SimFounder",
      mode: "manual",
      revision: 1,
      founder: true,
      active: true,
    },
    ...overrides,
  };
}

class MockWebSocket {
  public static instances: MockWebSocket[] = [];
  public onopen: (() => void) | null = null;
  public onmessage: ((ev: { data: string }) => void) | null = null;
  public onclose: (() => void) | null = null;

  constructor(_url: string) {
    MockWebSocket.instances.push(this);
    queueMicrotask(() => this.onopen?.());
  }

  public emit(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  public close(): void {}
}

describe("Founder Chat UI provider readiness, preview isolation, and error rendering", () => {
  afterEach(() => {
    cleanup();
    MockWebSocket.instances = [];
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function setupMockApp(options: {
    snapshot: ConnectionSnapshot;
    providers: ChatProviderOption[];
    initialChats?: ChatConversation[];
    onSend?: (payload: {
      conversationId: string;
      prompt: string;
      provider: string;
      model: string;
    }) => Promise<{ status: number; body: unknown }> | { status: number; body: unknown };
  }) {
    let currentProviders = [...options.providers];
    const createChatCalls: Array<Record<string, unknown>> = [];
    const sendCalls: Array<Record<string, unknown>> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;

      const makeResp = (status: number, payload: unknown) => ({
        ok: status >= 200 && status < 300,
        status,
        text: async () => JSON.stringify(payload),
        json: async () => payload,
      });

      if (url === "/api/connection") {
        return makeResp(200, { ok: true, snapshot: options.snapshot });
      }
      if (url === "/api/subscriptions") {
        return makeResp(200, { ok: true });
      }
      if (url === "/api/proposals") {
        return makeResp(200, { ok: true, items: [] });
      }
      if (url === "/api/saved-filters") {
        return makeResp(200, { ok: true, items: [] });
      }
      if (url === "/api/chat/providers") {
        return makeResp(200, { ok: true, providers: currentProviders });
      }
      if (url === "/api/chat/conversations" && method === "GET") {
        return makeResp(200, { ok: true, items: options.initialChats ?? [] });
      }
      if (url === "/api/chat/conversations" && method === "POST") {
        createChatCalls.push(body ?? {});
        const now = Math.floor(Date.now() / 1000);
        const conv: ChatConversation = {
          id: `chat_created_${createChatCalls.length}`,
          title: "New chat",
          provider: String(body?.provider ?? "local") as ChatConversation["provider"],
          model: String(body?.model ?? ""),
          modelPinned: false,
          createdAt: now,
          updatedAt: now,
          turns: [],
        };
        return makeResp(200, { ok: true, conversation: conv });
      }
      if (url === "/api/chat/send" && method === "POST") {
        sendCalls.push(body ?? {});
        if (options.onSend) {
          const res = await options.onSend(
            body as { conversationId: string; prompt: string; provider: string; model: string },
          );
          return makeResp(res.status, res.body);
        }
        return makeResp(202, {
          ok: true,
          conversation: {
            id: String(body?.conversationId ?? "chat_1"),
            title: String(body?.prompt ?? "Chat"),
            provider: String(body?.provider ?? "local"),
            model: String(body?.model ?? ""),
            modelPinned: true,
            createdAt: 1798000000,
            updatedAt: 1798000000,
            turns: [],
          },
        });
      }
      if (url === "/api/query") {
        return makeResp(200, { ok: true, response: { data: { items: [] }, warnings: [] } });
      }
      return makeResp(200, { ok: true });
    });

    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);

    async function openFounderChat() {
      await screen.findByText("SimFounder");
      fireEvent.click(screen.getByTestId("sidebar-messages"));
      const aiEntry = await screen.findByText(/AI assistant/i);
      fireEvent.click(aiEntry);
      await screen.findByPlaceholderText(/Ask Founder AI/i);
    }

    return {
      createChatCalls,
      sendCalls,
      openFounderChat,
      setProviders: (next: ChatProviderOption[]) => {
        currentProviders = next;
      },
      emitWs: (payload: unknown) => {
        for (const ws of MockWebSocket.instances) {
          ws.emit(payload);
        }
      },
    };
  }

  it("blocks starters, composer button, and keyboard Enter when connected providers are unavailable or unsupported", async () => {
    const app = setupMockApp({
      snapshot: makeSnapshot({ preview: false }),
      providers: [
        {
          id: "copilot",
          name: "Copilot",
          authenticated: true,
          ready: false,
          chatSupported: false,
          statusText: "Authenticated for CLI workers · Not supported in connected Founder Chat (use Local Ollama)",
          models: ["claude-sonnet-4.5"],
        },
        {
          id: "codex",
          name: "Codex",
          authenticated: false,
          ready: false,
          chatSupported: false,
          statusText: "login-required · Not supported in connected Founder Chat",
          models: [],
        },
        {
          id: "antigravity",
          name: "Antigravity CLI",
          authenticated: false,
          ready: false,
          chatSupported: false,
          statusText: "Unavailable · Not supported in connected Founder Chat",
          models: [],
        },
        {
          id: "local",
          name: "Local (Ollama)",
          authenticated: false,
          ready: false,
          chatSupported: true,
          statusText: "Ollama is not running on 127.0.0.1:11434.",
          models: [],
        },
      ],
    });

    render(<App />);
    await app.openFounderChat();

    const providerSelect = screen.getByLabelText("Chat provider") as HTMLSelectElement;
    await waitFor(() => {
      expect(providerSelect.value).toBe("local");
    });

    expect(screen.getByTestId("chat-provider-status").textContent).toContain(
      "Ollama is not running on 127.0.0.1:11434.",
    );

    const starterTexts = [
      "Summarize awaiting-verification tasks and active agents",
      "Check credit usage across agents this month",
      "Create task: Verify Linux Electron .deb package",
      "Delete temp files (test destructive Founder confirmation)",
    ];
    for (const label of starterTexts) {
      const btn = screen.getByRole("button", { name: label }) as HTMLButtonElement;
      expect(btn.disabled).toBe(true);
      fireEvent.click(btn);
    }

    const composer = screen.getByPlaceholderText(/Ask Founder AI/i) as HTMLTextAreaElement;
    const sendBtn = screen.getByRole("button", { name: /^Send$/i }) as HTMLButtonElement;
    fireEvent.change(composer, { target: { value: "Create task: Should never send" } });
    expect(sendBtn.disabled).toBe(true);
    fireEvent.click(sendBtn);
    fireEvent.keyDown(composer, { key: "Enter", shiftKey: false });

    expect(app.createChatCalls).toHaveLength(0);
    expect(app.sendCalls).toHaveLength(0);
    expect(composer.value).toBe("Create task: Should never send");

    // Switch to CLI-authenticated but chat-unsupported Copilot
    fireEvent.change(providerSelect, { target: { value: "copilot" } });
    await waitFor(() => {
      expect(screen.getByTestId("chat-provider-status").textContent).toMatch(
        /Not supported in connected Founder Chat/i,
      );
    });
    expect((screen.getByRole("button", { name: starterTexts[0] }) as HTMLButtonElement).disabled).toBe(true);
    expect(sendBtn.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: starterTexts[0] }));
    fireEvent.keyDown(composer, { key: "Enter", shiftKey: false });

    expect(app.createChatCalls).toHaveLength(0);
    expect(app.sendCalls).toHaveLength(0);
  });

  it("allows connected ready local provider to submit via starters and keyboard Enter and displays grounded 0-task reply", async () => {
    const app = setupMockApp({
      snapshot: makeSnapshot({ preview: false }),
      providers: [
        {
          id: "copilot",
          name: "Copilot",
          authenticated: true,
          ready: false,
          chatSupported: false,
          statusText: "Not supported in connected Founder Chat",
          models: ["claude-sonnet-4.5"],
        },
        {
          id: "local",
          name: "Local (Ollama)",
          authenticated: true,
          ready: true,
          chatSupported: true,
          statusText: "authenticated",
          models: ["qwen-stub:latest"],
        },
      ],
    });

    render(<App />);
    await app.openFounderChat();

    const providerSelect = screen.getByLabelText("Chat provider") as HTMLSelectElement;
    await waitFor(() => {
      expect(providerSelect.value).toBe("local");
    });
    expect(screen.queryByTestId("chat-provider-status")).toBeNull();

    const starterBtn = screen.getByRole("button", {
      name: "Summarize awaiting-verification tasks and active agents",
    }) as HTMLButtonElement;
    expect(starterBtn.disabled).toBe(false);
    fireEvent.click(starterBtn);

    await waitFor(() => {
      expect(app.sendCalls).toHaveLength(1);
    });
    expect(app.sendCalls[0]).toMatchObject({
      provider: "local",
      model: "qwen-stub:latest",
      prompt: "Summarize awaiting-verification tasks and active agents",
    });

    // Deliver grounded 0-task reply over WS
    act(() => {
      app.emitWs({
        type: "chat_update",
        conversation: {
          id: String(app.sendCalls[0].conversationId),
          title: "Summarize awaiting-verification tasks and active agents",
          provider: "local",
          model: "qwen-stub:latest",
          modelPinned: true,
          createdAt: 1798000000,
          updatedAt: 1798000001,
          turns: [
            {
              id: "turn_01",
              prompt: "Summarize awaiting-verification tasks and active agents",
              provider: "local",
              model: "qwen-stub:latest",
              createdAt: 1798000000,
              completedAt: 1798000001,
              state: "completed",
              actions: [
                {
                  id: "act_01",
                  step: 1,
                  category: "read",
                  summary: "List tasks",
                  state: "completed",
                  result: "Loaded 0 tasks record(s).",
                },
              ],
              reply: "Found 0 tasks in this workspace. Active agents: SimFounder.",
            },
          ],
        } satisfies ChatConversation,
      });
    });

    expect(await screen.findByText(/Found 0 tasks in this workspace/i)).toBeTruthy();
    expect(document.body.textContent).not.toContain("task_5555");
    expect(document.body.textContent).not.toContain("Atlas");
    expect(document.body.textContent).not.toContain("project_4444");

    // Submit follow-up via keyboard Enter
    const composer = screen.getByPlaceholderText(/Ask Founder AI/i) as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: "Check active agents" } });
    fireEvent.keyDown(composer, { key: "Enter", shiftKey: false });
    await waitFor(() => {
      expect(app.sendCalls).toHaveLength(2);
    });
    expect(app.sendCalls[1]).toMatchObject({
      provider: "local",
      model: "qwen-stub:latest",
      prompt: "Check active agents",
    });
    await waitFor(() => {
      expect(composer.value).toBe("");
    });
  });

  it("keeps preview functional in preview mode and clears preview providers when switching to connected mode", async () => {
    const app = setupMockApp({
      snapshot: makeSnapshot({ preview: true }),
      providers: [
        {
          id: "copilot",
          name: "Copilot",
          authenticated: true,
          ready: true,
          chatSupported: true,
          statusText: "Authenticated (Preview)",
          models: ["claude-sonnet-4.5"],
        },
        {
          id: "antigravity",
          name: "Antigravity CLI",
          authenticated: false,
          ready: false,
          chatSupported: true,
          statusText: "Not installed",
          models: [],
        },
      ],
    });

    render(<App />);
    await app.openFounderChat();

    const providerSelect = screen.getByLabelText("Chat provider") as HTMLSelectElement;
    await waitFor(() => {
      expect(providerSelect.value).toBe("copilot");
    });

    const starterBtn = screen.getByRole("button", {
      name: "Summarize awaiting-verification tasks and active agents",
    }) as HTMLButtonElement;
    expect(starterBtn.disabled).toBe(false);

    // Selecting unready antigravity inside preview mode disables submission
    fireEvent.change(providerSelect, { target: { value: "antigravity" } });
    await waitFor(() => {
      expect(starterBtn.disabled).toBe(true);
    });
    fireEvent.click(starterBtn);
    expect(app.sendCalls).toHaveLength(0);

    // Switch back to ready copilot in preview mode -> submits cleanly
    fireEvent.change(providerSelect, { target: { value: "copilot" } });
    await waitFor(() => {
      expect(starterBtn.disabled).toBe(false);
    });
    fireEvent.click(starterBtn);
    await waitFor(() => {
      expect(app.sendCalls).toHaveLength(1);
    });

    // Switch from Preview to Connected mode where no provider is ready -> clears preview providers
    app.setProviders([
      {
        id: "copilot",
        name: "Copilot",
        authenticated: false,
        ready: false,
        chatSupported: false,
        statusText: "Not supported in connected Founder Chat",
        models: [],
      },
      {
        id: "local",
        name: "Local (Ollama)",
        authenticated: false,
        ready: false,
        chatSupported: true,
        statusText: "Local Ollama unavailable",
        models: [],
      },
    ]);

    act(() => {
      app.emitWs({
        type: "connection_snapshot",
        snapshot: makeSnapshot({ preview: false }),
      });
    });

    await waitFor(() => {
      expect(providerSelect.value).toBe("local");
      expect(screen.getByTestId("chat-provider-status").textContent).toContain("Local Ollama unavailable");
    });
    const connectedStarter = screen.getByRole("button", {
      name: "Summarize awaiting-verification tasks and active agents",
    }) as HTMLButtonElement;
    expect(connectedStarter.disabled).toBe(true);
  });

  it("renders failed turns with useful structured error text and settled failed cards (no [object Object] or stuck running)", async () => {
    const failedChat: ChatConversation = {
      id: "chat_failed_01",
      title: "Failed turn",
      provider: "local",
      model: "qwen-stub:latest",
      modelPinned: true,
      createdAt: 1798000000,
      updatedAt: 1798000002,
      turns: [
        {
          id: "turn_failed_01",
          prompt: "Inspect tasks",
          provider: "local",
          model: "qwen-stub:latest",
          createdAt: 1798000000,
          completedAt: 1798000002,
          state: "failed",
          reply: "",
          error: "Local Ollama returned HTTP 500: Model runner crashed with OOM",
          actions: [
            {
              id: "act_failed_01",
              step: 1,
              category: "read",
              summary: "List tasks",
              state: "failed",
              detail: "Read scope denied for workspace tasks",
            },
          ],
        },
      ],
    };

    const app = setupMockApp({
      snapshot: makeSnapshot({ preview: false }),
      initialChats: [failedChat],
      providers: [
        {
          id: "local",
          name: "Local (Ollama)",
          authenticated: true,
          ready: true,
          chatSupported: true,
          statusText: "authenticated",
          models: ["qwen-stub:latest"],
        },
      ],
      onSend: () => ({
        status: 400,
        body: { ok: false, error: { code: "prerequisite", message: "Local model stopped responding." } },
      }),
    });

    render(<App />);
    await app.openFounderChat();

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Local Ollama returned HTTP 500: Model runner crashed with OOM");
    expect(screen.getByText("Read scope denied for workspace tasks")).toBeTruthy();
    expect(screen.getAllByText(/^failed$/i).length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText(/^running$/i)).toBeNull();
    expect(document.body.textContent).not.toContain("[object Object]");

    // Sending when server rejects with 400 preserves prompt text and shows readable notice
    const composer = screen.getByPlaceholderText(/Ask Founder AI/i) as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: "Retry prompt" } });
    fireEvent.keyDown(composer, { key: "Enter", shiftKey: false });
    await waitFor(() => {
      expect(screen.getByText("Local model stopped responding.")).toBeTruthy();
    });
    expect(composer.value).toBe("Retry prompt");
    expect(document.body.textContent).not.toContain("[object Object]");
  });
});

class LiveUiFixtureCLIAdapter implements AgentCLIAdapter {
  public readonly queries: ReadQuery[] = [];
  public readonly mutations: Array<{ mutation: Mutation; operationId: string }> = [];
  private listeners = new Set<(event: ObservationEvent) => void>();

  constructor(
    private readonly options: {
      tasks?: JSONObject[];
      onMutate?: (mutation: Mutation, operationId: string) => Promise<CLIResponse>;
    } = {},
  ) {}

  public async query(q: ReadQuery): Promise<CLIResponse> {
    this.queries.push(q);
    switch (q.kind) {
      case "version":
        return { data: { api_version: 2, schema_version: 2, version: "0.3.99" }, warnings: [] };
      case "help":
        return { data: { commands: ["task", "agent", "status", "provider"] }, warnings: [] };
      case "identity":
        return {
          data: {
            instance_id: "inst_ui_live_01",
            agent_id: FOUNDER_ID,
            device_id: "dev_ui_live_01",
            generation: 1,
          } satisfies IdentityBinding as unknown as JSONObject,
          warnings: [],
        };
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
      case "provider":
        if (q.id === "local") {
          return {
            data: {
              provider: "local",
              authentication: "authenticated",
              models: ["qwen-stub:latest"],
            },
            warnings: [],
          };
        }
        return {
          data: {
            provider: q.id ?? "unknown",
            authentication: "login-required",
            models: [],
          },
          warnings: [],
        };
      case "tasks":
        return { data: { items: this.options.tasks ?? [] }, warnings: [] };
      case "agents":
        return {
          data: {
            items: [{ id: FOUNDER_ID, name: "SimFounder", mode: "manual", active: true, founder: true }],
          },
          warnings: [],
        };
      default:
        return { data: { items: [] }, warnings: [] };
    }
  }

  public async mutate(mutation: Mutation, operationId: string): Promise<CLIResponse> {
    this.mutations.push({ mutation, operationId });
    if (this.options.onMutate) {
      return this.options.onMutate(mutation, operationId);
    }
    return { data: { id: `res_${operationId}` }, operation_id: operationId, warnings: [] };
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

describe("Founder Chat live server-to-DOM regressions for read grounding and uncertain write halt", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  async function mountLiveApp(options: {
    ollamaHandler: (
      req: { model: string; messages: Array<{ role: string; content: string }> },
      callIndex: number,
    ) => { status?: number; body: unknown };
    adapter?: LiveUiFixtureCLIAdapter;
  }) {
    const ollamaRequests: Array<{ model: string; messages: Array<{ role: string; content: string }> }> = [];
    const ollamaServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          model: string;
          messages: Array<{ role: string; content: string }>;
        };
        const callIndex = ollamaRequests.length;
        ollamaRequests.push(parsed);
        const reply = options.ollamaHandler(parsed, callIndex);
        res.statusCode = reply.status ?? 200;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end(JSON.stringify(reply.body));
      });
    });
    await new Promise<void>((resolve) => ollamaServer.listen(0, "127.0.0.1", () => resolve()));
    const ollamaAddr = ollamaServer.address();
    const ollamaPort = typeof ollamaAddr === "object" && ollamaAddr ? ollamaAddr.port : 0;
    const ollamaUrl = `http://127.0.0.1:${ollamaPort}`;

    const adapter = options.adapter ?? new LiveUiFixtureCLIAdapter({ tasks: [] });
    const storeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "fdn-chat-ui-live-"));
    const server = new FoundationLocalServer({
      port: 0,
      storeRoot,
      createCliAdapter: () => adapter,
      chatService: new FounderChatService({ ollamaBaseUrl: ollamaUrl }),
    });
    const started = await server.start();
    await server.connect({
      preview: false,
      settings: { executable: "/usr/bin/agent-cli", configuration: "" },
    });

    const nativeFetch = globalThis.fetch.bind(globalThis);
    const openSockets = new Set<NodeWebSocket>();

    class BridgedWebSocket {
      public onopen: (() => void) | null = null;
      public onmessage: ((ev: { data: string }) => void) | null = null;
      public onclose: (() => void) | null = null;
      private readonly sock: NodeWebSocket;

      constructor(_url: string) {
        const wsUrl = started.url.replace(/^http:/, "ws:") + "/ws";
        this.sock = new NodeWebSocket(wsUrl);
        openSockets.add(this.sock);
        this.sock.on("open", () => this.onopen?.());
        this.sock.on("message", (data) => {
          this.onmessage?.({ data: data.toString("utf8") });
        });
        this.sock.on("close", () => {
          openSockets.delete(this.sock);
          this.onclose?.();
        });
      }

      public close(): void {
        this.sock.close();
      }
    }

    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const target = url.startsWith("/") ? `${started.url}${url}` : input;
      const { signal: _jsdomSignal, ...rest } = init ?? {};
      const headers = new Headers(rest.headers);
      headers.set("Connection", "close");
      return nativeFetch(target, { ...rest, headers });
    });
    vi.stubGlobal("WebSocket", BridgedWebSocket as unknown as typeof WebSocket);

    cleanups.push(async () => {
      for (const sock of openSockets) {
        sock.terminate();
      }
      openSockets.clear();
      await server.stop();
      ollamaServer.closeAllConnections?.();
      await new Promise<void>((resolve) => ollamaServer.close(() => resolve()));
      fs.rmSync(storeRoot, { recursive: true, force: true });
    });

    render(<App />);
    await screen.findByText("SimFounder");
    fireEvent.click(screen.getByTestId("sidebar-messages"));
    const aiEntry = await screen.findByText(/AI assistant/i);
    fireEvent.click(aiEntry);
    const composer = (await screen.findByPlaceholderText(/Ask Founder AI/i)) as HTMLTextAreaElement;
    const providerSelect = screen.getByLabelText("Chat provider") as HTMLSelectElement;
    await waitFor(
      () => {
        expect(providerSelect.value).toBe("local");
        expect(screen.queryByTestId("chat-provider-status")).toBeNull();
      },
      { timeout: 5000 },
    );

    return { adapter, ollamaRequests, composer };
  }

  it("grounds connected browser replies in completed reads for done:true, omitted done, and round-limit fallback", async () => {
    const cases: Array<{
      label: string;
      firstRound: Record<string, unknown>;
      repeatForever?: boolean;
      expectedCalls: number;
      expectedCompletedBadges: number;
      expectedText: RegExp;
    }> = [
      {
        label: "done:true pre-read guess",
        firstRound: {
          reply: "There are 7 tasks open right now.",
          done: true,
          actions: [{ type: "read", summary: "List tasks", query: { kind: "tasks", limit: 50 } }],
        },
        expectedCalls: 2,
        expectedCompletedBadges: 2,
        expectedText: /Grounded result: 0 tasks\./i,
      },
      {
        label: "omitted done pre-read guess",
        firstRound: {
          reply: "There are 7 tasks open right now.",
          actions: [{ type: "read", summary: "List tasks", query: { kind: "tasks", limit: 50 } }],
        },
        expectedCalls: 2,
        expectedCompletedBadges: 2,
        expectedText: /Grounded result: 0 tasks\./i,
      },
      {
        label: "round-limit fallback",
        firstRound: {
          reply: "There are 7 tasks open right now.",
          done: true,
          actions: [{ type: "read", summary: "List tasks", query: { kind: "tasks", limit: 50 } }],
        },
        repeatForever: true,
        expectedCalls: 4,
        expectedCompletedBadges: 5,
        expectedText: /Loaded 0 tasks record\(s\)\./i,
      },
    ];

    for (const c of cases) {
      const live = await mountLiveApp({
        ollamaHandler: (req, callIndex) => {
          if (callIndex === 0 || c.repeatForever) {
            return {
              body: {
                message: {
                  content: JSON.stringify(c.firstRound),
                },
              },
            };
          }
          const lastUser = req.messages[req.messages.length - 1]?.content ?? "{}";
          const obs = JSON.parse(lastUser) as {
            results: Array<{ data?: { items?: unknown[] } }>;
          };
          const count = obs.results[0]?.data?.items?.length ?? -1;
          return {
            body: {
              message: {
                content: JSON.stringify({
                  reply: `Grounded result: ${count} tasks.`,
                  actions: [],
                  done: true,
                }),
              },
            },
          };
        },
      });

      fireEvent.change(live.composer, { target: { value: `Check tasks (${c.label})` } });
      fireEvent.keyDown(live.composer, { key: "Enter", shiftKey: false });

      await waitFor(
        () => {
          const replyBubble = document.querySelector(".msg-bubble:not(.mine)");
          expect(replyBubble?.textContent ?? "").toMatch(c.expectedText);
          expect(screen.getAllByText(/^completed$/i)).toHaveLength(c.expectedCompletedBadges);
        },
        { timeout: 8000 },
      );

      const replyBubble = document.querySelector(".msg-bubble:not(.mine)");
      expect(replyBubble?.textContent ?? "").not.toContain("7 tasks");
      expect(live.ollamaRequests).toHaveLength(c.expectedCalls);
      expect(document.body.textContent).not.toContain("7 tasks");
      expect(live.adapter.mutations).toHaveLength(0);

      cleanup();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      while (cleanups.length > 0) {
        const fn = cleanups.pop()!;
        await fn();
      }
    }
  }, 25000);

  it("halts after an uncertain write in connected browser chat with one dispatch, one retained proposal, and an unresolved turn", async () => {
    const adapter = new LiveUiFixtureCLIAdapter({
      tasks: [],
      onMutate: async () => {
        throw {
          code: "unavailable",
          message: "Backend acknowledgement dropped mid-write.",
          retryable: true,
        } satisfies CLIFailure;
      },
    });

    const live = await mountLiveApp({
      adapter,
      ollamaHandler: () => ({
        body: {
          message: {
            content: JSON.stringify({
              reply: "Created your follow-up task.",
              done: false,
              actions: [
                {
                  type: "mutate",
                  summary: "Create follow-up task",
                  mutation: {
                    kind: "taskCreate",
                    body: {
                      title: "Uncertain UI write check",
                      project_id: "project_ui_01",
                      description: "Must not dispatch twice.",
                    },
                  },
                },
              ],
            }),
          },
        },
      }),
    });

    fireEvent.change(live.composer, { target: { value: "Create follow-up task" } });
    fireEvent.keyDown(live.composer, { key: "Enter", shiftKey: false });

    await waitFor(
      () => {
        expect(screen.getByRole("status")).toBeTruthy();
        expect(screen.getByText(/1 unconfirmed/i)).toBeTruthy();
      },
      { timeout: 5000 },
    );

    expect(live.ollamaRequests).toHaveLength(1);
    expect(adapter.mutations).toHaveLength(1);
    const opId = adapter.mutations[0].operationId;
    expect(opId).toMatch(/^ui_/);

    // Action card + turn status are both visibly uncertain, never completed or running
    expect(screen.getByText(`Proposal: ${opId}`)).toBeTruthy();
    expect(screen.getAllByText(/^uncertain$/i)).toHaveLength(2);
    expect(screen.queryByText(/^completed$/i)).toBeNull();
    expect(screen.queryByText(/^running$/i)).toBeNull();
    expect(document.body.textContent).not.toContain("Created your follow-up task.");
    expect(document.body.textContent).toContain("Backend acknowledgement dropped mid-write.");

    // Clicking "Reconcile in Diagnostics" opens Diagnostics with the single retained proposal
    fireEvent.click(screen.getByRole("button", { name: /Reconcile in Diagnostics/i }));
    await waitFor(() => {
      expect(screen.getByText(/Retained operation proposals \(1\)/i)).toBeTruthy();
      expect(screen.getByText(opId)).toBeTruthy();
      expect(screen.getByRole("button", { name: /Reconcile exact op/i })).toBeTruthy();
    });
  }, 15000);
});
