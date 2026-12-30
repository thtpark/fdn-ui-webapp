import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ChatConversation,
  ChatProviderOption,
  ConnectionSnapshot,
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
