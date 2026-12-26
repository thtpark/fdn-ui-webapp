import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectionSnapshot, JSONObject, JSONValue, ReadQuery } from "../shared/types";
import { App } from "../src/App";

const FOUNDER_ID = "agent_11111111111111111111111111111111";
const WORKER_ID = "agent_22222222222222222222222222222222";
const DELEGATE_ID = "agent_33333333333333333333333333333333";

const AGENTS: JSONObject[] = [
  { id: FOUNDER_ID, name: "SimFounder", founder: true, active: true, mode: "manual", revision: 1 },
  { id: WORKER_ID, name: "SimWorker", founder: false, active: true, mode: "ai", revision: 1 },
  { id: DELEGATE_ID, name: "SimDelegate", founder: false, active: true, mode: "ai", revision: 1 },
];

function makeSnapshot(actor: {
  id: string;
  name: string;
  founder: boolean;
  mode?: "ai" | "manual";
  generation?: number;
}): ConnectionSnapshot {
  const gen = actor.generation ?? 1;
  return {
    connected: true,
    preview: false,
    settings: { executable: "/usr/bin/agent-cli", configuration: `/tmp/${actor.name.toLowerCase()}.json` },
    binding: {
      instance_id: "inst_test_01",
      agent_id: actor.id,
      device_id: actor.id,
      generation: gen,
    },
    actor: {
      raw: { id: actor.id, name: actor.name, founder: actor.founder, active: true, mode: actor.mode ?? "manual", revision: 1 },
      id: actor.id,
      name: actor.name,
      mode: actor.mode ?? "manual",
      revision: 1,
      founder: actor.founder,
      active: true,
    },
    availableCommands: ["message inbox", "room list", "agent list"],
    unresolvedCount: 0,
  };
}

class MockWebSocket {
  public static instances: MockWebSocket[] = [];
  public onopen: (() => void) | null = null;
  public onmessage: ((ev: { data: string }) => void) | null = null;
  public onclose: (() => void) | null = null;
  public onerror: (() => void) | null = null;

  constructor(_url: string) {
    MockWebSocket.instances.push(this);
  }

  emitMessage(payload: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  close() {}
}

interface HarnessOptions {
  initialSnapshot: ConnectionSnapshot;
  handleInboxQuery: (snapshot: ConnectionSnapshot, query: ReadQuery) => Promise<Response> | Response;
  rooms?: JSONObject[] | ((snapshot: ConnectionSnapshot) => JSONObject[]);
  roomMessagesByRoomId?: Record<string, JSONObject[]> | ((snapshot: ConnectionSnapshot, roomId: string) => JSONObject[]);
  agents?: JSONObject[];
  onMutate?: (body: unknown, snapshot: ConnectionSnapshot) => void;
}

function jsonResponse(payload: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  } as unknown as Response;
}

function setupHarness(opts: HarnessOptions) {
  let currentSnapshot = opts.initialSnapshot;
  const mutationCalls: Array<{ url: string; body: unknown }> = [];
  const inboxQueryCalls: Array<{ actorId: string | undefined; query: ReadQuery }> = [];

  MockWebSocket.instances = [];
  vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;

    if (url === "/api/connection") {
      return jsonResponse({ ok: true, snapshot: currentSnapshot });
    }
    if (url === "/api/subscriptions") {
      return jsonResponse({ ok: true });
    }
    if (url === "/api/proposals") {
      return jsonResponse({ ok: true, items: [] });
    }
    if (url === "/api/saved-filters") {
      return jsonResponse({ ok: true, items: [] });
    }
    if (url === "/api/chat/conversations") {
      return jsonResponse({ ok: true, items: [] });
    }
    if (url === "/api/chat/providers") {
      return jsonResponse({ ok: true, providers: [] });
    }
    if (url === "/api/mutate") {
      mutationCalls.push({ url, body });
      opts.onMutate?.(body, currentSnapshot);
      return jsonResponse({ ok: true, proposal: { id: "ui_unexpected", state: "accepted" }, snapshot: currentSnapshot });
    }
    if (url === "/api/query") {
      const query = body as ReadQuery;
      if (query.kind === "inbox") {
        inboxQueryCalls.push({ actorId: currentSnapshot.actor?.id, query });
        return await opts.handleInboxQuery(currentSnapshot, query);
      }
      if (query.kind === "agents") {
        return jsonResponse({ ok: true, response: { data: { items: opts.agents ?? AGENTS }, warnings: [] } });
      }
      if (query.kind === "rooms") {
        const roomItems =
          typeof opts.rooms === "function" ? opts.rooms(currentSnapshot) : (opts.rooms ?? []);
        return jsonResponse({ ok: true, response: { data: { items: roomItems }, warnings: [] } });
      }
      if (query.kind === "room" && query.id) {
        const roomItems =
          typeof opts.rooms === "function" ? opts.rooms(currentSnapshot) : (opts.rooms ?? []);
        const found = roomItems.find((r) => r.id === query.id) ?? { id: query.id };
        return jsonResponse({ ok: true, response: { data: found, warnings: [] } });
      }
      if (query.kind === "roomMessages" && query.id) {
        const messages =
          typeof opts.roomMessagesByRoomId === "function"
            ? opts.roomMessagesByRoomId(currentSnapshot, query.id)
            : (opts.roomMessagesByRoomId?.[query.id] ?? []);
        return jsonResponse({ ok: true, response: { data: { items: messages, next_cursor: null }, warnings: [] } });
      }
      const emptyData: JSONValue =
        query.kind === "taskSummary" || query.kind === "work"
          ? {}
          : { items: [], next_cursor: null };
      return jsonResponse({ ok: true, response: { data: emptyData, warnings: [] } });
    }
    return jsonResponse({ ok: true });
  });

  vi.stubGlobal("fetch", fetchMock);

  return {
    mutationCalls,
    inboxQueryCalls,
    setSnapshot(next: ConnectionSnapshot) {
      currentSnapshot = next;
    },
    emitSnapshot(next: ConnectionSnapshot) {
      currentSnapshot = next;
      for (const ws of MockWebSocket.instances) {
        ws.emitMessage({ type: "connection_snapshot", snapshot: next });
      }
    },
  };
}

async function openMessagesWorkspace() {
  const messagesNav = await screen.findByTestId("sidebar-messages");
  fireEvent.click(messagesNav);
  await screen.findByTestId("inbox-messages-section");
}

describe("MessagesWorkspace inbox separation, error states, refresh, account isolation, and passive viewing", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    MockWebSocket.instances = [];
  });

  it("renders three ordinary messages and one help alert once each in separate sections without passive mutations", async () => {
    const founderSnap = makeSnapshot({ id: FOUNDER_ID, name: "SimFounder", founder: true });
    const inboxItems: JSONObject[] = [
      {
        id: "message_ord_01",
        sender_id: WORKER_ID,
        recipient_id: FOUNDER_ID,
        kind: "direct",
        origin: "ai",
        state: "pending",
        urgent: false,
        body: "Ordinary update #1: staging build passed all checks.",
        created_at: 1797600100,
      },
      {
        id: "message_ord_02",
        sender_id: DELEGATE_ID,
        recipient_id: FOUNDER_ID,
        kind: "request",
        origin: "human",
        state: "pending",
        urgent: false,
        body: "Ordinary request #2: please review the queued deployment checklist.",
        request: {
          action: { kind: "work", project_id: "project_mvp", task_id: "task_100" },
          state: "pending",
        },
        created_at: 1797600200,
      },
      {
        id: "message_ord_03",
        sender_id: WORKER_ID,
        recipient_id: FOUNDER_ID,
        kind: "direct",
        origin: "service",
        state: "pending",
        urgent: false,
        body: "Ordinary update #3: accepted operational request and attached notes.",
        request_update: {
          request_id: "message_req_prev",
          state: "accepted",
          reason: "Confirmed task scope",
        },
        created_at: 1797600300,
      },
      {
        id: "message_help_01",
        sender_id: WORKER_ID,
        recipient_id: FOUNDER_ID,
        kind: "session",
        origin: "service",
        urgent: true,
        state: "pending",
        body: "Protected help alert: Codex authentication expired on SimWorker.",
        help: {
          mode: "tmux",
          purpose: "authentication",
          provider: "codex",
          reason: "Provider login expired",
        },
        created_at: 1797600400,
      },
    ];

    const harness = setupHarness({
      initialSnapshot: founderSnap,
      handleInboxQuery: () =>
        jsonResponse({ ok: true, response: { data: { items: inboxItems, next_cursor: null }, warnings: [] } }),
    });

    render(<App />);
    await openMessagesWorkspace();

    const alertsSection = screen.getByTestId("inbox-alerts-section");
    const messagesSection = screen.getByTestId("inbox-messages-section");

    await waitFor(() => {
      expect(within(alertsSection).getByText(/Protected alerts & handoffs \(1\)/)).toBeInTheDocument();
      expect(within(messagesSection).getByText(/Inbox messages \(3\)/)).toBeInTheDocument();
    });

    // Alert is shown once in protected alerts section, never in ordinary inbox
    expect(within(alertsSection).getByTestId("inbox-alert-message_help_01")).toBeInTheDocument();
    expect(within(alertsSection).getByText("SimWorker")).toBeInTheDocument();
    expect(
      within(alertsSection).getByText("Protected help alert: Codex authentication expired on SimWorker."),
    ).toBeInTheDocument();
    expect(
      within(messagesSection).queryByText("Protected help alert: Codex authentication expired on SimWorker."),
    ).not.toBeInTheDocument();

    // Three ordinary messages are shown once each in inbox messages section, never in alerts
    for (const item of [
      { id: "message_ord_01", sender: "SimWorker", body: "Ordinary update #1: staging build passed all checks." },
      { id: "message_ord_02", sender: "SimDelegate", body: "Ordinary request #2: please review the queued deployment checklist." },
      { id: "message_ord_03", sender: "SimWorker", body: "Ordinary update #3: accepted operational request and attached notes." },
    ]) {
      const row = within(messagesSection).getByTestId(`inbox-message-${item.id}`);
      expect(within(row).getByText(item.sender)).toBeInTheDocument();
      expect(within(row).getByText(item.body)).toBeInTheDocument();
      expect(within(alertsSection).queryByText(item.body)).not.toBeInTheDocument();
      expect(screen.getAllByText(item.body)).toHaveLength(1);
    }

    // Passively click the operational request message and verify full passive detail pane
    fireEvent.click(within(messagesSection).getByTestId("inbox-message-message_ord_02"));
    const detailPane = await screen.findByTestId("inbox-detail-pane");
    expect(within(detailPane).getByText("Operational request")).toBeInTheDocument();
    expect(
      within(detailPane).getByText(/Viewing passively does not acknowledge, accept, defer, or decline this request\./),
    ).toBeInTheDocument();

    // Passively inspect the protected alert too
    fireEvent.click(within(alertsSection).getByRole("button", { name: "View alert" }));
    expect(
      within(screen.getByTestId("inbox-detail-pane")).getByText(
        "Protected help alert: Codex authentication expired on SimWorker.",
      ),
    ).toBeInTheDocument();

    // Zero mutations fired during load or passive viewing of ordinary messages, requests, or alerts
    expect(harness.mutationCalls).toHaveLength(0);
  });

  it("keeps unrelated unread rooms unread during passive inbox entry, refresh, and detail viewing, and acknowledges reads only after intentional room navigation", async () => {
    const founderSnap = makeSnapshot({ id: FOUNDER_ID, name: "SimFounder", founder: true });
    let roomUnreadCount = 1;
    let roomMessages: JSONObject[] = [
      {
        id: "rmsg_unread_01",
        room_id: "room_unread_01",
        sender_id: WORKER_ID,
        origin: "ai",
        body: "Incoming unread room update from SimWorker.",
        read_by: [],
        created_at: 1797600450,
      },
    ];
    let inboxItems: JSONObject[] = [
      {
        id: "message_mix_01",
        sender_id: WORKER_ID,
        recipient_id: FOUNDER_ID,
        kind: "direct",
        origin: "ai",
        state: "pending",
        urgent: false,
        body: "Mixed fixture ordinary message #1.",
        created_at: 1797600100,
      },
      {
        id: "message_mix_02",
        sender_id: DELEGATE_ID,
        recipient_id: FOUNDER_ID,
        kind: "request",
        origin: "human",
        state: "pending",
        urgent: false,
        body: "Mixed fixture operational request #2.",
        request: {
          action: { kind: "work", project_id: "project_mvp", task_id: "task_100" },
          state: "pending",
        },
        created_at: 1797600200,
      },
      {
        id: "message_mix_03",
        sender_id: WORKER_ID,
        recipient_id: FOUNDER_ID,
        kind: "direct",
        origin: "service",
        state: "pending",
        urgent: false,
        body: "Mixed fixture ordinary message #3.",
        created_at: 1797600300,
      },
      {
        id: "message_help_mix_01",
        sender_id: WORKER_ID,
        recipient_id: FOUNDER_ID,
        kind: "session",
        origin: "service",
        urgent: true,
        state: "pending",
        body: "Mixed fixture protected help alert.",
        help: {
          mode: "tmux",
          purpose: "authentication",
          provider: "codex",
        },
        created_at: 1797600400,
      },
    ];

    const harness = setupHarness({
      initialSnapshot: founderSnap,
      rooms: () => [
        {
          id: "room_unread_01",
          kind: "direct",
          name: "Worker Direct Room",
          member_ids: [FOUNDER_ID, WORKER_ID],
          unread_count: roomUnreadCount,
          last_message_preview: "Incoming unread room update from SimWorker.",
          last_message_at: 1797600450,
        },
      ],
      roomMessagesByRoomId: (_snap, roomId) => (roomId === "room_unread_01" ? roomMessages : []),
      handleInboxQuery: () =>
        jsonResponse({ ok: true, response: { data: { items: inboxItems, next_cursor: null }, warnings: [] } }),
      onMutate: (body, snap) => {
        const mutation = (body as { mutation?: { kind?: string; target?: string } })?.mutation;
        if (mutation?.kind === "roomRead" && mutation.target === "room_unread_01") {
          roomUnreadCount = 0;
          const actorId = snap.actor?.id;
          if (actorId) {
            roomMessages = roomMessages.map((msg) => ({
              ...msg,
              read_by: [actorId],
            }));
          }
        }
      },
    });

    render(<App />);
    await openMessagesWorkspace();

    const alertsSection = screen.getByTestId("inbox-alerts-section");
    const messagesSection = screen.getByTestId("inbox-messages-section");
    const roomsSection = screen.getByTestId("rooms-section");

    // 1. Passive entry: inbox items and unread room render without selecting or acknowledging the room
    await waitFor(() => {
      expect(within(alertsSection).getByText(/Protected alerts & handoffs \(1\)/)).toBeInTheDocument();
      expect(within(messagesSection).getByText(/Inbox messages \(3\)/)).toBeInTheDocument();
      expect(within(roomsSection).getByTestId("room-row-room_unread_01")).toBeInTheDocument();
    });
    expect(within(roomsSection).getByText("1")).toBeInTheDocument();
    expect(screen.getByText("Select an inbox message, alert, or room to view.")).toBeInTheDocument();
    expect(screen.queryByTestId("room-timeline")).not.toBeInTheDocument();
    expect(harness.mutationCalls).toHaveLength(0);

    // 2. Refresh (both Refresh inbox and topbar Refresh) and filter changes while passively on Messages: unread room remains untouched
    inboxItems = [
      ...inboxItems,
      {
        id: "message_mix_04",
        sender_id: DELEGATE_ID,
        recipient_id: FOUNDER_ID,
        kind: "direct",
        origin: "human",
        state: "pending",
        body: "Mixed fixture ordinary message #4 after refresh.",
        created_at: 1797600500,
      },
    ];
    fireEvent.click(screen.getByRole("button", { name: "Refresh inbox" }));
    await waitFor(() => {
      expect(within(messagesSection).getByText(/Inbox messages \(4\)/)).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    fireEvent.click(screen.getByRole("button", { name: "Direct" }));
    fireEvent.click(screen.getByRole("button", { name: "All" }));
    expect(within(roomsSection).getByText("1")).toBeInTheDocument();
    expect(screen.queryByTestId("room-timeline")).not.toBeInTheDocument();
    expect(harness.mutationCalls).toHaveLength(0);

    // 3. Passive inbox detail viewing (ordinary message, request, alert, refresh while open, and close)
    fireEvent.click(within(messagesSection).getByTestId("inbox-message-message_mix_02"));
    const detailPane = await screen.findByTestId("inbox-detail-pane");
    expect(within(detailPane).getByText("Operational request")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Refresh inbox" }));
    fireEvent.click(within(alertsSection).getByRole("button", { name: "View alert" }));
    expect(
      within(await screen.findByTestId("inbox-detail-pane")).getByText("Mixed fixture protected help alert."),
    ).toBeInTheDocument();
    fireEvent.click(within(screen.getByTestId("inbox-detail-pane")).getByRole("button", { name: /Close/i }));
    expect(screen.getByText("Select an inbox message, alert, or room to view.")).toBeInTheDocument();
    expect(screen.queryByTestId("room-timeline")).not.toBeInTheDocument();
    expect(within(roomsSection).getByText("1")).toBeInTheDocument();
    expect(harness.mutationCalls).toHaveLength(0);

    // 4. Intentional room navigation: clicking the unread room opens it and acknowledges read once
    fireEvent.click(within(roomsSection).getByTestId("room-row-room_unread_01"));
    const timeline = await screen.findByTestId("room-timeline");
    expect(within(timeline).getByText("Incoming unread room update from SimWorker.")).toBeInTheDocument();
    await waitFor(() => {
      expect(harness.mutationCalls).toHaveLength(1);
    });
    expect(harness.mutationCalls[0]?.body).toMatchObject({
      mutation: {
        kind: "roomRead",
        target: "room_unread_01",
        body: { up_to_message_id: "rmsg_unread_01" },
      },
    });
    await waitFor(() => {
      expect(within(roomsSection).queryByText("1")).not.toBeInTheDocument();
    });

    // 5. Navigating away and returning passively to Messages after a new unread message must not mark it read
    fireEvent.click(screen.getByTestId("sidebar-tasks"));
    roomUnreadCount = 1;
    roomMessages = [
      ...roomMessages,
      {
        id: "rmsg_unread_02",
        room_id: "room_unread_01",
        sender_id: WORKER_ID,
        origin: "ai",
        body: "Second unread room update while user was on Tasks.",
        read_by: [],
        created_at: 1797600600,
      },
    ];
    await openMessagesWorkspace();
    await waitFor(() => {
      expect(within(screen.getByTestId("rooms-section")).getByText("1")).toBeInTheDocument();
    });
    expect(screen.getByText("Select an inbox message, alert, or room to view.")).toBeInTheDocument();
    expect(harness.mutationCalls).toHaveLength(1);
  });

  it("acknowledges room reads when intentionally navigating to a room via an entity link inside an inbox message", async () => {
    const founderSnap = makeSnapshot({ id: FOUNDER_ID, name: "SimFounder", founder: true });
    const targetRoomId = "room_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    let roomUnreadCount = 1;
    const roomMessages: JSONObject[] = [
      {
        id: "rmsg_linked_01",
        room_id: targetRoomId,
        sender_id: DELEGATE_ID,
        origin: "human",
        body: "Linked room message awaiting read.",
        read_by: [],
        created_at: 1797600700,
      },
    ];

    const harness = setupHarness({
      initialSnapshot: founderSnap,
      rooms: () => [
        {
          id: targetRoomId,
          kind: "group",
          name: "Release Room",
          member_ids: [FOUNDER_ID, DELEGATE_ID],
          unread_count: roomUnreadCount,
          last_message_preview: "Linked room message awaiting read.",
          last_message_at: 1797600700,
        },
      ],
      roomMessagesByRoomId: (_snap, roomId) => (roomId === targetRoomId ? roomMessages : []),
      handleInboxQuery: () =>
        jsonResponse({
          ok: true,
          response: {
            data: {
              items: [
                {
                  id: "message_with_room_ref",
                  sender_id: DELEGATE_ID,
                  recipient_id: FOUNDER_ID,
                  kind: "direct",
                  origin: "human",
                  state: "pending",
                  body: `Please check @${targetRoomId} when ready.`,
                  created_at: 1797600710,
                },
              ],
              next_cursor: null,
            },
            warnings: [],
          },
        }),
      onMutate: (body) => {
        const mutation = (body as { mutation?: { kind?: string; target?: string } })?.mutation;
        if (mutation?.kind === "roomRead" && mutation.target === targetRoomId) {
          roomUnreadCount = 0;
        }
      },
    });

    render(<App />);
    await openMessagesWorkspace();

    // Passive entry and passive inbox detail view do not acknowledge the unread room
    const msgRow = await screen.findByTestId("inbox-message-message_with_room_ref");
    fireEvent.click(msgRow);
    const detailPane = await screen.findByTestId("inbox-detail-pane");
    expect(harness.mutationCalls).toHaveLength(0);

    // Intentionally clicking the @room_... entity link navigates into that room and acknowledges read
    const roomLinkBtn = within(detailPane).getByRole("button", { name: new RegExp(targetRoomId) });
    fireEvent.click(roomLinkBtn);

    await waitFor(() => {
      expect(harness.mutationCalls).toHaveLength(1);
    });
    expect(harness.mutationCalls[0]?.body).toMatchObject({
      mutation: {
        kind: "roomRead",
        target: targetRoomId,
        body: { up_to_message_id: "rmsg_linked_01" },
      },
    });
    const timeline = await screen.findByTestId("room-timeline");
    expect(within(timeline).getByText("Linked room message awaiting read.")).toBeInTheDocument();
  });

  it("supports preview help_scope alerts alongside ordinary from/to messages without mutations", async () => {
    const founderSnap = makeSnapshot({ id: FOUNDER_ID, name: "SimFounder", founder: true });
    const previewStyleItems: JSONObject[] = [
      {
        id: "msg_help_scope_1",
        from: WORKER_ID,
        to: FOUNDER_ID,
        body: "Copilot session expired on SimWorker.",
        urgent: true,
        help_scope: { kind: "provider_sign_in", provider: "copilot", mode: "tmux" },
        created_at: 1797600500,
      },
      {
        id: "msg_plain_1",
        from: DELEGATE_ID,
        to: FOUNDER_ID,
        body: "Plain preview message from SimDelegate.",
        help_scope: null,
        created_at: 1797600400,
      },
    ];

    const harness = setupHarness({
      initialSnapshot: founderSnap,
      handleInboxQuery: () =>
        jsonResponse({ ok: true, response: { data: { items: previewStyleItems }, warnings: [] } }),
    });

    render(<App />);
    await openMessagesWorkspace();

    const alertsSection = screen.getByTestId("inbox-alerts-section");
    const messagesSection = screen.getByTestId("inbox-messages-section");

    await waitFor(() => {
      expect(within(alertsSection).getByText("Copilot session expired on SimWorker.")).toBeInTheDocument();
      expect(within(messagesSection).getByText("Plain preview message from SimDelegate.")).toBeInTheDocument();
    });

    fireEvent.click(within(alertsSection).getByRole("button", { name: /Help SimWorker/i }));
    expect(await screen.findByText(/Explicit role-authorized assistance controls/i)).toBeInTheDocument();
    expect(harness.mutationCalls).toHaveLength(0);
  });

  it("renders clean empty states when the inbox has no messages or alerts", async () => {
    const founderSnap = makeSnapshot({ id: FOUNDER_ID, name: "SimFounder", founder: true });
    const harness = setupHarness({
      initialSnapshot: founderSnap,
      handleInboxQuery: () =>
        jsonResponse({ ok: true, response: { data: { items: [], next_cursor: null }, warnings: [] } }),
    });

    render(<App />);
    await openMessagesWorkspace();

    const alertsSection = screen.getByTestId("inbox-alerts-section");
    const messagesSection = screen.getByTestId("inbox-messages-section");

    await waitFor(() => {
      expect(within(alertsSection).getByText(/Protected alerts & handoffs \(0\)/)).toBeInTheDocument();
      expect(within(alertsSection).getByText("No protected handoff alerts.")).toBeInTheDocument();
      expect(within(messagesSection).getByText(/Inbox messages \(0\)/)).toBeInTheDocument();
      expect(within(messagesSection).getByText("No ordinary inbox messages.")).toBeInTheDocument();
    });

    expect(screen.queryByTestId("inbox-error")).not.toBeInTheDocument();
    expect(harness.mutationCalls).toHaveLength(0);
  });

  it("surfaces failed initial and refresh inbox loads and recovers cleanly on retry", async () => {
    const founderSnap = makeSnapshot({ id: FOUNDER_ID, name: "SimFounder", founder: true });
    let phase: "fail-initial" | "succeed" | "fail-refresh" | "succeed-after-refresh" = "fail-initial";

    const harness = setupHarness({
      initialSnapshot: founderSnap,
      handleInboxQuery: () => {
        if (phase === "fail-initial") {
          return jsonResponse(
            { ok: false, error: { code: "unavailable", message: "Inbox transport offline", retryable: true } },
            500,
          );
        }
        if (phase === "succeed") {
          return jsonResponse({
            ok: true,
            response: {
              data: {
                items: [
                  {
                    id: "message_recovered_1",
                    sender_id: WORKER_ID,
                    recipient_id: FOUNDER_ID,
                    kind: "direct",
                    body: "Recovered inbox message after retry.",
                    created_at: 1797601000,
                  },
                ],
              },
              warnings: [],
            },
          });
        }
        if (phase === "fail-refresh") {
          return jsonResponse(
            { ok: false, error: { code: "unavailable", message: "Temporary refresh timeout", retryable: true } },
            500,
          );
        }
        return jsonResponse({
          ok: true,
          response: {
            data: {
              items: [
                {
                  id: "message_recovered_1",
                  sender_id: WORKER_ID,
                  recipient_id: FOUNDER_ID,
                  kind: "direct",
                  body: "Recovered inbox message after retry.",
                  created_at: 1797601000,
                },
                {
                  id: "message_recovered_2",
                  sender_id: DELEGATE_ID,
                  recipient_id: FOUNDER_ID,
                  kind: "direct",
                  body: "Fresh message loaded after refresh retry.",
                  created_at: 1797601100,
                },
              ],
            },
            warnings: [],
          },
        });
      },
    });

    render(<App />);
    await openMessagesWorkspace();

    const errBanner = await screen.findByTestId("inbox-error");
    expect(within(errBanner).getByText(/Could not load inbox: Inbox transport offline/)).toBeInTheDocument();
    expect(within(errBanner).getByText("Inbox unavailable.")).toBeInTheDocument();
    expect(screen.queryByText("No ordinary inbox messages.")).not.toBeInTheDocument();

    // Retry recovers from initial failure
    phase = "succeed";
    fireEvent.click(within(errBanner).getByRole("button", { name: "Retry" }));

    const messagesSection = screen.getByTestId("inbox-messages-section");
    await waitFor(() => {
      expect(screen.queryByTestId("inbox-error")).not.toBeInTheDocument();
      expect(within(messagesSection).getByText("Recovered inbox message after retry.")).toBeInTheDocument();
    });

    // Failed refresh retains previously loaded same-account item and surfaces the error
    phase = "fail-refresh";
    fireEvent.click(screen.getByRole("button", { name: "Refresh inbox" }));

    const refreshErr = await screen.findByTestId("inbox-error");
    expect(within(refreshErr).getByText(/Temporary refresh timeout/)).toBeInTheDocument();
    expect(within(refreshErr).getByText("Showing last loaded inbox items.")).toBeInTheDocument();
    expect(within(messagesSection).getByText("Recovered inbox message after retry.")).toBeInTheDocument();

    // Retry clears error and shows updated items
    phase = "succeed-after-refresh";
    fireEvent.click(within(refreshErr).getByRole("button", { name: "Retry" }));

    await waitFor(() => {
      expect(screen.queryByTestId("inbox-error")).not.toBeInTheDocument();
      expect(within(messagesSection).getByText("Fresh message loaded after refresh retry.")).toBeInTheDocument();
    });
    expect(screen.getAllByText("Recovered inbox message after retry.")).toHaveLength(1);
    expect(harness.mutationCalls).toHaveLength(0);
  });

  it("refreshes inbox on demand and displays newly arrived messages once without duplicates", async () => {
    const founderSnap = makeSnapshot({ id: FOUNDER_ID, name: "SimFounder", founder: true });
    let items: JSONObject[] = [
      {
        id: "message_init_1",
        sender_id: WORKER_ID,
        recipient_id: FOUNDER_ID,
        kind: "direct",
        body: "Initial ordinary message.",
        created_at: 1797602000,
      },
    ];

    const harness = setupHarness({
      initialSnapshot: founderSnap,
      handleInboxQuery: () =>
        jsonResponse({ ok: true, response: { data: { items, next_cursor: null }, warnings: [] } }),
    });

    render(<App />);
    await openMessagesWorkspace();

    const messagesSection = screen.getByTestId("inbox-messages-section");
    await waitFor(() => {
      expect(within(messagesSection).getByText(/Inbox messages \(1\)/)).toBeInTheDocument();
    });

    items = [
      ...items,
      {
        id: "message_arrived_2",
        sender_id: DELEGATE_ID,
        recipient_id: FOUNDER_ID,
        kind: "direct",
        body: "Newly arrived message after refresh.",
        created_at: 1797602100,
      },
    ];

    fireEvent.click(screen.getByRole("button", { name: "Refresh inbox" }));

    await waitFor(() => {
      expect(within(messagesSection).getByText(/Inbox messages \(2\)/)).toBeInTheDocument();
      expect(within(messagesSection).getByText("Newly arrived message after refresh.")).toBeInTheDocument();
    });
    expect(screen.getAllByText("Initial ordinary message.")).toHaveLength(1);
    expect(screen.getAllByText("Newly arrived message after refresh.")).toHaveLength(1);
    expect(harness.mutationCalls).toHaveLength(0);
  });

  it("isolates inbox messages per recipient and discards stale in-flight fetches on account switch", async () => {
    const founderSnap = makeSnapshot({ id: FOUNDER_ID, name: "SimFounder", founder: true, generation: 1 });
    const workerSnap = makeSnapshot({ id: WORKER_ID, name: "SimWorker", founder: false, mode: "ai", generation: 1 });

    let holdNextFounderInbox = false;
    let resolveDelayedFounderInbox: ((res: Response) => void) | null = null;

    const harness = setupHarness({
      initialSnapshot: founderSnap,
      rooms: (snap) =>
        snap.actor?.id === WORKER_ID
          ? [
              {
                id: "room_worker_unread",
                kind: "direct",
                name: "Founder Direct",
                member_ids: [FOUNDER_ID, WORKER_ID],
                unread_count: 1,
                last_message_preview: "Unread room message on switched account.",
                last_message_at: 1797603250,
              },
            ]
          : [],
      roomMessagesByRoomId: (snap, roomId) =>
        snap.actor?.id === WORKER_ID && roomId === "room_worker_unread"
          ? [
              {
                id: "rmsg_worker_unread_1",
                room_id: "room_worker_unread",
                sender_id: FOUNDER_ID,
                body: "Unread room message on switched account.",
                read_by: [],
                created_at: 1797603250,
              },
            ]
          : [],
      handleInboxQuery: (snap) => {
        if (snap.actor?.id === FOUNDER_ID) {
          const founderPayload = jsonResponse({
            ok: true,
            response: {
              data: {
                items: [
                  {
                    id: "message_founder_only",
                    sender_id: DELEGATE_ID,
                    recipient_id: FOUNDER_ID,
                    kind: "direct",
                    body: "Founder-private operational note.",
                    created_at: 1797603000,
                  },
                  {
                    id: "message_wrong_recipient",
                    sender_id: DELEGATE_ID,
                    recipient_id: WORKER_ID,
                    kind: "direct",
                    body: "Cross-account message that must never appear for Founder.",
                    created_at: 1797603050,
                  },
                  {
                    id: "message_help_founder",
                    sender_id: WORKER_ID,
                    recipient_id: FOUNDER_ID,
                    kind: "session",
                    origin: "service",
                    body: "Founder-only help alert.",
                    help: { mode: "tmux", purpose: "authentication", provider: "codex" },
                    created_at: 1797603100,
                  },
                ],
              },
              warnings: [],
            },
          });
          if (holdNextFounderInbox) {
            holdNextFounderInbox = false;
            return new Promise<Response>((resolve) => {
              resolveDelayedFounderInbox = resolve;
            });
          }
          return founderPayload;
        }
        return jsonResponse({
          ok: true,
          response: {
            data: {
              items: [
                {
                  id: "message_worker_only",
                  sender_id: FOUNDER_ID,
                  recipient_id: WORKER_ID,
                  kind: "request",
                  origin: "human",
                  state: "pending",
                  body: "Worker-private operational task request.",
                  request: { action: { kind: "work", project_id: "project_mvp", task_id: "task_2" }, state: "pending" },
                  created_at: 1797603200,
                },
              ],
            },
            warnings: [],
          },
        });
      },
    });

    render(<App />);
    await openMessagesWorkspace();

    const alertsSection = screen.getByTestId("inbox-alerts-section");
    const messagesSection = screen.getByTestId("inbox-messages-section");

    await waitFor(() => {
      expect(within(messagesSection).getByText("Founder-private operational note.")).toBeInTheDocument();
      expect(within(alertsSection).getByText("Founder-only help alert.")).toBeInTheDocument();
    });
    // Cross-recipient message in payload is filtered out
    expect(screen.queryByText("Cross-account message that must never appear for Founder.")).not.toBeInTheDocument();

    // Open Founder's inbox message passively
    fireEvent.click(within(messagesSection).getByTestId("inbox-message-message_founder_only"));
    expect(await screen.findByTestId("inbox-detail-pane")).toBeInTheDocument();

    // Trigger an in-flight Founder refresh that will resolve late
    holdNextFounderInbox = true;
    fireEvent.click(screen.getByRole("button", { name: "Refresh inbox" }));
    await waitFor(() => {
      expect(resolveDelayedFounderInbox).not.toBeNull();
    });

    // Switch active account to SimWorker via live connection snapshot
    await act(async () => {
      harness.emitSnapshot(workerSnap);
    });

    await waitFor(() => {
      expect(within(messagesSection).getByText("Worker-private operational task request.")).toBeInTheDocument();
      expect(within(alertsSection).getByText(/Protected alerts & handoffs \(0\)/)).toBeInTheDocument();
    });

    // Founder's messages, alerts, and open detail pane must be completely cleared
    expect(screen.queryByText("Founder-private operational note.")).not.toBeInTheDocument();
    expect(screen.queryByText("Founder-only help alert.")).not.toBeInTheDocument();
    expect(screen.queryByTestId("inbox-detail-pane")).not.toBeInTheDocument();

    // Now resolve the stale Founder inbox response late and verify it does NOT bleed into Worker's inbox
    await act(async () => {
      resolveDelayedFounderInbox?.(
        jsonResponse({
          ok: true,
          response: {
            data: {
              items: [
                {
                  id: "message_founder_late_stale",
                  sender_id: DELEGATE_ID,
                  recipient_id: FOUNDER_ID,
                  kind: "direct",
                  body: "Late stale Founder payload.",
                  created_at: 1797603999,
                },
              ],
            },
            warnings: [],
          },
        }),
      );
    });

    await waitFor(() => {
      expect(within(messagesSection).getByText("Worker-private operational task request.")).toBeInTheDocument();
    });
    expect(screen.queryByText("Late stale Founder payload.")).not.toBeInTheDocument();
    expect(harness.mutationCalls).toHaveLength(0);
  });
});
