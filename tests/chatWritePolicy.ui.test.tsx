import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ChatConversation,
  ConnectionSnapshot,
  ProposalRecord,
} from "../shared/types";
import { App } from "../src/App";

const FOUNDER_ID = "agent_11111111111111111111111111111111";
const DELEGATE_ID = "agent_22222222222222222222222222222222";

function makeSnapshot(overrides?: Partial<ConnectionSnapshot> & { mode?: "ai" | "manual"; founder?: boolean }): ConnectionSnapshot {
  const mode = overrides?.mode ?? "manual";
  const founder = overrides?.founder ?? true;
  return {
    connected: true,
    preview: false,
    settings: { executable: "/usr/bin/agent-cli", configuration: "" },
    availableCommands: ["task", "agent"],
    unresolvedCount: overrides?.unresolvedCount ?? 0,
    binding: {
      instance_id: "inst_ui_test",
      agent_id: founder ? FOUNDER_ID : DELEGATE_ID,
      device_id: "dev_ui_test",
      generation: 1,
    },
    actor: {
      raw: {
        id: founder ? FOUNDER_ID : DELEGATE_ID,
        name: founder ? "SimFounder" : "SimDelegate",
        mode,
        founder,
        active: true,
      },
      id: founder ? FOUNDER_ID : DELEGATE_ID,
      name: founder ? "SimFounder" : "SimDelegate",
      mode,
      revision: 1,
      founder,
      active: true,
    },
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

describe("Founder Chat UI confirmation, policy denial, and proposal visibility", () => {
  afterEach(() => {
    cleanup();
    MockWebSocket.instances = [];
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function setupAppMock(options: {
    snapshot: ConnectionSnapshot;
    initialChats?: ChatConversation[];
    initialProposals?: ProposalRecord[];
    onConfirm?: (payload: { confirmationId: string; approved: boolean }) => Promise<{
      status: number;
      body: unknown;
    }>;
    onSend?: (payload: { conversationId: string; prompt: string; provider: string; model: string }) => Promise<{
      status: number;
      body: unknown;
    }>;
  }) {
    let proposals = [...(options.initialProposals ?? [])];
    const confirmCalls: Array<{ confirmationId: string; approved: boolean }> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;

      if (url === "/api/connection") {
        return { ok: true, status: 200, json: async () => ({ ok: true, snapshot: options.snapshot }) };
      }
      if (url === "/api/subscriptions") {
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      if (url === "/api/proposals") {
        return { ok: true, status: 200, json: async () => ({ ok: true, items: proposals }) };
      }
      if (url === "/api/saved-filters") {
        return { ok: true, status: 200, json: async () => ({ ok: true, items: [] }) };
      }
      if (url === "/api/chat/conversations" && method === "GET") {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, items: options.initialChats ?? [] }),
        };
      }
      if (url === "/api/chat/providers") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            providers: [
              {
                id: "local",
                name: "Local (Ollama)",
                authenticated: true,
                ready: true,
                statusText: "Ready",
                models: ["stub-model"],
              },
            ],
          }),
        };
      }
      if (url === "/api/chat/send" && method === "POST" && options.onSend) {
        const res = await options.onSend(
          body as { conversationId: string; prompt: string; provider: string; model: string },
        );
        return {
          ok: res.status >= 200 && res.status < 300,
          status: res.status,
          json: async () => res.body,
        };
      }
      if (url === "/api/chat/confirm" && method === "POST") {
        confirmCalls.push(body as { confirmationId: string; approved: boolean });
        if (options.onConfirm) {
          const res = await options.onConfirm(body as { confirmationId: string; approved: boolean });
          return {
            ok: res.status >= 200 && res.status < 300,
            status: res.status,
            json: async () => res.body,
          };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      if (url === "/api/query") {
        return { ok: true, status: 200, json: async () => ({ ok: true, response: { data: { items: [] }, warnings: [] } }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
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
      confirmCalls,
      openFounderChat,
      setProposals: (next: ProposalRecord[]) => {
        proposals = next;
      },
      emitWs: (payload: unknown) => {
        for (const ws of MockWebSocket.instances) {
          ws.emit(payload);
        }
      },
    };
  }

  it("prevents duplicate Allow & Run confirmation clicks and updates retained proposals live on WS events", async () => {
    let resolveConfirm!: (res: { status: number; body: unknown }) => void;
    const confirmPromise = new Promise<{ status: number; body: unknown }>((resolve) => {
      resolveConfirm = resolve;
    });

    const snapshot = makeSnapshot({ mode: "manual", founder: true });
    const pendingChat: ChatConversation = {
      id: "chat_confirm_01",
      title: "Reset delegate usage",
      provider: "local",
      model: "stub-model",
      modelPinned: true,
      createdAt: 1798000000,
      updatedAt: 1798000000,
      turns: [
        {
          id: "turn_01",
          prompt: "Reset delegate usage",
          provider: "local",
          model: "stub-model",
          createdAt: 1798000000,
          state: "running",
          reply: "",
          actions: [
            {
              id: "act_01",
              step: 1,
              category: "mutate",
              summary: "Reset delegate usage",
              state: "awaiting_confirmation",
            },
          ],
          pendingConfirmation: {
            id: "confirm_once_01",
            conversationId: "chat_confirm_01",
            turnId: "turn_01",
            title: "Reset credit usage counter",
            summary: "Reset delegate usage",
            commandPreview: `usageReset ${DELEGATE_ID}`,
            reason: "Requires Founder confirmation.",
            action: {
              type: "mutate",
              mutation: { kind: "usageReset", target: DELEGATE_ID, body: { reason: "UI test" } },
            },
          },
        },
      ],
    };

    const mock = setupAppMock({
      snapshot,
      initialChats: [pendingChat],
      onConfirm: () => confirmPromise,
    });

    render(<App />);
    await mock.openFounderChat();

    const allowBtn = await screen.findByRole("button", { name: /Allow & Run/i });
    const denyBtn = screen.getByRole("button", { name: /^Deny$/i });

    // Rapid double click triggers only one confirmation request
    fireEvent.click(allowBtn);
    fireEvent.click(allowBtn);
    expect(mock.confirmCalls).toHaveLength(1);
    expect(mock.confirmCalls[0]).toEqual({ confirmationId: "confirm_once_01", approved: true });
    expect(allowBtn).toBeDisabled();
    expect(denyBtn).toBeDisabled();

    const uncertainProposal: ProposalRecord = {
      id: "ui_chat_uncertain_01",
      binding: snapshot.binding!,
      settings: snapshot.settings,
      mutation: { kind: "usageReset", target: DELEGATE_ID, body: { reason: "UI test" } },
      createdAt: 1798000010,
      updatedAt: 1798000010,
      state: "uncertain",
      failure: { code: "unavailable", message: "Backend stream closed.", retryable: true },
      warnings: [],
    };
    mock.setProposals([uncertainProposal]);

    await act(async () => {
      resolveConfirm({ status: 200, body: { ok: true } });
      mock.emitWs({
        type: "chat_update",
        conversation: {
          ...pendingChat,
          turns: [
            {
              ...pendingChat.turns[0],
              state: "completed",
              pendingConfirmation: undefined,
              reply: "Uncertain outcome retained for reconciliation.",
              actions: [
                {
                  id: "act_01",
                  step: 1,
                  category: "mutate",
                  summary: "Reset delegate usage",
                  state: "uncertain",
                  operationId: "ui_chat_uncertain_01",
                  result: "Uncertain outcome (unavailable): Backend stream closed.",
                },
              ],
            },
          ],
        },
      });
      mock.emitWs({
        type: "connection_snapshot",
        snapshot: { ...snapshot, unresolvedCount: 1 },
      });
      mock.emitWs({ type: "proposals_updated" });
    });

    await waitFor(() => {
      expect(screen.getByText(/Proposal: ui_chat_uncertain_01/i)).toBeInTheDocument();
      expect(screen.getByText(/1 unconfirmed/i)).toBeInTheDocument();
    });

    // Clicking "1 unconfirmed" opens Diagnostics showing the retained chat proposal
    fireEvent.click(screen.getByRole("button", { name: /1 unconfirmed/i }));
    await waitFor(() => {
      expect(screen.getByText(/Retained operation proposals \(1\)/i)).toBeInTheDocument();
      expect(screen.getByText("ui_chat_uncertain_01")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /Reconcile exact op/i })).toBeInTheDocument();
    });
  });

  it("surfaces 403 policy denials from /api/chat/confirm cleanly in the UI when mode changes before confirmation", async () => {
    const snapshot = makeSnapshot({ mode: "manual", founder: true });
    const pendingChat: ChatConversation = {
      id: "chat_confirm_02",
      title: "Mode drift confirmation",
      provider: "local",
      model: "stub-model",
      modelPinned: true,
      createdAt: 1798000000,
      updatedAt: 1798000000,
      turns: [
        {
          id: "turn_02",
          prompt: "Reset delegate usage",
          provider: "local",
          model: "stub-model",
          createdAt: 1798000000,
          state: "running",
          reply: "",
          actions: [
            {
              id: "act_02",
              step: 1,
              category: "mutate",
              summary: "Reset delegate usage",
              state: "awaiting_confirmation",
            },
          ],
          pendingConfirmation: {
            id: "confirm_mode_drift_01",
            conversationId: "chat_confirm_02",
            turnId: "turn_02",
            title: "Reset credit usage counter",
            summary: "Reset delegate usage",
            commandPreview: `usageReset ${DELEGATE_ID}`,
            reason: "Requires Founder confirmation.",
            action: {
              type: "mutate",
              mutation: { kind: "usageReset", target: DELEGATE_ID, body: { reason: "Mode drift" } },
            },
          },
        },
      ],
    };

    const mock = setupAppMock({
      snapshot,
      initialChats: [pendingChat],
      onConfirm: async () => ({
        status: 403,
        body: {
          ok: false,
          error: {
            code: "permission-denied",
            message: "Publishing requires authoritative Manual mode. Switch to Manual mode first.",
            retryable: false,
          },
        },
      }),
    });

    render(<App />);
    await mock.openFounderChat();

    const allowBtn = await screen.findByRole("button", { name: /Allow & Run/i });
    fireEvent.click(allowBtn);

    await waitFor(() => {
      const notice = screen.getByText(/Publishing requires authoritative Manual mode/i);
      expect(notice).toBeInTheDocument();
    });

    // Server broadcasts denied action card and updated AI snapshot
    await act(async () => {
      mock.emitWs({
        type: "chat_update",
        conversation: {
          ...pendingChat,
          turns: [
            {
              ...pendingChat.turns[0],
              state: "completed",
              pendingConfirmation: undefined,
              actions: [
                {
                  id: "act_02",
                  step: 1,
                  category: "mutate",
                  summary: "Reset delegate usage",
                  state: "denied",
                  detail: "Publishing requires authoritative Manual mode. Switch to Manual mode first.",
                },
              ],
            },
          ],
        },
      });
    });

    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /Allow & Run/i })).not.toBeInTheDocument();
      const cards = screen.getAllByText(/denied/i);
      expect(cards.length).toBeGreaterThan(0);
    });
  });

  it("hides AI Assistant entry from non-Founder accounts", async () => {
    setupAppMock({
      snapshot: makeSnapshot({ mode: "manual", founder: false }),
    });

    render(<App />);
    await screen.findByText("SimDelegate");
    fireEvent.click(screen.getByTestId("sidebar-messages"));

    await waitFor(() => {
      expect(screen.queryByText(/AI Assistant/i)).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /Allow & Run/i })).not.toBeInTheDocument();
    });
    const sidebar = screen.getByRole("navigation", { name: /Primary navigation/i });
    expect(within(sidebar).queryByText(/AI Chat/i)).not.toBeInTheDocument();
  });

  it("does not let a stale HTTP 202 /api/chat/send ack overwrite a fresher WS chat_update with pending confirmation", async () => {
    let resolveSend!: (res: { status: number; body: unknown }) => void;
    const sendPromise = new Promise<{ status: number; body: unknown }>((resolve) => {
      resolveSend = resolve;
    });

    const snapshot = makeSnapshot({ mode: "manual", founder: true });
    const baseChat: ChatConversation = {
      id: "chat_ws_race_01",
      title: "Race check",
      provider: "local",
      model: "stub-model",
      modelPinned: true,
      createdAt: 1798000000,
      updatedAt: 1798000000,
      turns: [],
    };

    const mock = setupAppMock({
      snapshot,
      initialChats: [baseChat],
      onSend: () => sendPromise,
    });

    render(<App />);
    await mock.openFounderChat();

    const composer = await screen.findByPlaceholderText(/Ask Founder AI/i);
    fireEvent.change(composer, { target: { value: "Reset delegate usage" } });
    const sendBtn = await screen.findByRole("button", { name: /^Send$/i });
    await waitFor(() => expect(sendBtn).not.toBeDisabled());
    fireEvent.click(sendBtn);

    // WebSocket delivers the progressed turn with pendingConfirmation BEFORE HTTP 202 resolves
    await act(async () => {
      mock.emitWs({
        type: "chat_update",
        conversation: {
          ...baseChat,
          turns: [
            {
              id: "turn_race_01",
              prompt: "Reset delegate usage",
              provider: "local",
              model: "stub-model",
              createdAt: 1798000001,
              state: "running",
              reply: "",
              actions: [
                {
                  id: "act_race_01",
                  step: 1,
                  category: "mutate",
                  summary: "Reset delegate usage",
                  state: "awaiting_confirmation",
                },
              ],
              pendingConfirmation: {
                id: "confirm_race_01",
                conversationId: baseChat.id,
                turnId: "turn_race_01",
                title: "Reset credit usage counter",
                summary: "Reset delegate usage",
                commandPreview: `usageReset ${DELEGATE_ID}`,
                reason: "Requires Founder confirmation.",
                action: {
                  type: "mutate",
                  mutation: { kind: "usageReset", target: DELEGATE_ID, body: { reason: "Race test" } },
                },
              },
            },
          ],
        },
      });
    });

    expect(await screen.findByRole("button", { name: /Allow & Run/i })).toBeInTheDocument();

    // Now the stale HTTP 202 snapshot (captured before actions/confirmation were added) resolves
    await act(async () => {
      resolveSend({
        status: 202,
        body: {
          ok: true,
          conversation: {
            ...baseChat,
            turns: [
              {
                id: "turn_race_01",
                prompt: "Reset delegate usage",
                provider: "local",
                model: "stub-model",
                createdAt: 1798000001,
                state: "running",
                reply: "",
                actions: [],
              },
            ],
          },
        },
      });
    });

    // Confirmation controls must remain visible
    expect(screen.getByRole("button", { name: /Allow & Run/i })).toBeInTheDocument();
  });

  it("clears proposals on disconnect or connection switch and ignores stale in-flight proposal fetches", async () => {
    const snapA = makeSnapshot({ mode: "manual", founder: true });
    const propA: ProposalRecord = {
      id: "ui_conn_a_only_01",
      binding: snapA.binding!,
      settings: snapA.settings,
      mutation: { kind: "taskCreate", body: { title: "Conn A task" } },
      createdAt: 1798000100,
      updatedAt: 1798000100,
      state: "uncertain",
      failure: { code: "unavailable", message: "Delayed on connection A.", retryable: true },
      warnings: [],
    };

    let holdNextProposalsFetch = false;
    let releaseProposalsFetch!: (items: ProposalRecord[]) => void;

    const baseProposalsFetch = vi.fn(async () => {
      if (holdNextProposalsFetch) {
        holdNextProposalsFetch = false;
        return await new Promise<ProposalRecord[]>((resolve) => {
          releaseProposalsFetch = resolve;
        });
      }
      return [propA];
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/connection") {
        return { ok: true, status: 200, json: async () => ({ ok: true, snapshot: { ...snapA, unresolvedCount: 1 } }) };
      }
      if (url === "/api/proposals") {
        const items = await baseProposalsFetch();
        return { ok: true, status: 200, json: async () => ({ ok: true, items }) };
      }
      if (url === "/api/subscriptions" || url === "/api/saved-filters") {
        return { ok: true, status: 200, json: async () => ({ ok: true, items: [] }) };
      }
      if (url === "/api/chat/conversations") {
        return { ok: true, status: 200, json: async () => ({ ok: true, items: [] }) };
      }
      if (url === "/api/chat/providers") {
        return { ok: true, status: 200, json: async () => ({ ok: true, providers: [] }) };
      }
      if (url === "/api/query") {
        return { ok: true, status: 200, json: async () => ({ ok: true, response: { data: { items: [] }, warnings: [] } }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, method: init?.method }) };
    });

    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);

    render(<App />);
    await screen.findByText("SimFounder");

    // Open Diagnostics via the unresolved count badge to see Connection A's proposal
    const badge = await screen.findByRole("button", { name: /1 unconfirmed/i });
    fireEvent.click(badge);
    await waitFor(() => {
      expect(screen.getByText("ui_conn_a_only_01")).toBeInTheDocument();
    });

    // Trigger an invalidation fetch for Connection A, hold it in flight, then switch to Connection B
    holdNextProposalsFetch = true;
    await act(async () => {
      for (const ws of MockWebSocket.instances) {
        ws.emit({ type: "proposals_updated" });
      }
    });

    const snapB: ConnectionSnapshot = {
      ...makeSnapshot({ mode: "manual", founder: false }),
      binding: {
        instance_id: "inst_conn_b",
        agent_id: DELEGATE_ID,
        device_id: "dev_b",
        generation: 1,
      },
      unresolvedCount: 0,
    };
    baseProposalsFetch.mockImplementation(async () => []);

    await act(async () => {
      for (const ws of MockWebSocket.instances) {
        ws.emit({ type: "connection_snapshot", snapshot: snapB });
      }
    });

    // Resolve the stale Connection A fetch AFTER Connection B became active
    await act(async () => {
      releaseProposalsFetch([propA]);
    });

    await waitFor(() => {
      expect(screen.getByText("SimDelegate")).toBeInTheDocument();
      expect(screen.queryByText("ui_conn_a_only_01")).not.toBeInTheDocument();
      expect(screen.getByText(/Retained operation proposals \(0\)/i)).toBeInTheDocument();
    });

    // Disconnecting clears proposals, and reconnecting to Connection A reloads its retained proposal
    await act(async () => {
      for (const ws of MockWebSocket.instances) {
        ws.emit({
          type: "connection_snapshot",
          snapshot: {
            connected: false,
            preview: false,
            settings: snapA.settings,
            availableCommands: [],
            unresolvedCount: 0,
          },
        });
      }
    });

    baseProposalsFetch.mockImplementation(async () => [propA]);
    await act(async () => {
      for (const ws of MockWebSocket.instances) {
        ws.emit({
          type: "connection_snapshot",
          snapshot: { ...snapA, unresolvedCount: 1 },
        });
      }
    });

    await waitFor(() => {
      expect(screen.getByText("SimFounder")).toBeInTheDocument();
      expect(screen.getByText("ui_conn_a_only_01")).toBeInTheDocument();
    });
  });
});
