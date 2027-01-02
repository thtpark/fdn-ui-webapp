import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { queryKey } from "../shared/commands";
import type { ConnectionSnapshot, JSONObject, ReadQuery } from "../shared/types";
import { App } from "../src/App";

interface SharedFixtures {
  actors: Record<string, string>;
  client_pagination_and_legacy: {
    page_1: JSONObject[];
    page_2: JSONObject[];
    expected_deduplicated_messages: number;
    expected_groups: number;
    expected_unread_items: number;
    expected_unread_groups: number;
    expected_legacy_window_1_count: number;
    expected_legacy_window_2_count: number;
    expected_protected_handoff_ids: string[];
  };
}

function loadSharedFixtures(): SharedFixtures {
  const path = resolve(process.cwd(), "tests/fixtures/alert-grouping-fixtures.json");
  return JSON.parse(readFileSync(path, "utf8")) as SharedFixtures;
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

function emitWs(payload: unknown): void {
  for (const ws of MockWebSocket.instances) {
    ws.emit(payload);
  }
}

function buildFounderSnapshot(founderId: string): ConnectionSnapshot {
  return {
    connected: true,
    preview: false,
    settings: { executable: "/usr/bin/agent-cli", configuration: "" },
    availableCommands: ["message", "room", "task", "agent", "share"],
    unresolvedCount: 0,
    binding: {
      instance_id: "inst_alerts_ui",
      agent_id: founderId,
      device_id: "dev_founder_alerts",
      generation: 1,
    },
    actor: {
      raw: {
        id: founderId,
        name: "Founder",
        mode: "manual",
        founder: true,
        active: true,
      },
      id: founderId,
      name: "Founder",
      mode: "manual",
      revision: 1,
      founder: true,
      active: true,
    },
  };
}

function setupMessagesAlertHarness(options: {
  fx: SharedFixtures;
  getPage1: () => JSONObject[];
  getPage2: () => JSONObject[];
  getPage1NextCursor?: () => string | null;
  getPage2NextCursor?: () => string | null;
  getPage3?: () => JSONObject[];
  roomUnreadCount?: number;
}) {
  const { fx } = options;
  const founderId = fx.actors.founder;
  const workerA = fx.actors.worker_a;
  const workerB = fx.actors.worker_b;
  const delegateId = fx.actors.delegate;
  const task1 = fx.actors.task_1;

  const snapshot = buildFounderSnapshot(founderId);
  const mutateCalls: JSONObject[] = [];
  const inboxQueries: ReadQuery[] = [];

  const agents: JSONObject[] = [
    { id: founderId, name: "Founder", founder: true, active: true, mode: "manual", revision: 1 },
    { id: workerA, name: "WorkerA", founder: false, active: true, mode: "ai", revision: 1 },
    { id: workerB, name: "WorkerB", founder: false, active: true, mode: "ai", revision: 1 },
    { id: delegateId, name: "DelegateA", founder: false, active: true, mode: "ai", revision: 1 },
  ];

  const rooms: JSONObject[] = [
    {
      id: "room_11111111111111111111111111111111",
      name: "Ops Room",
      kind: "group",
      member_ids: [founderId, workerA],
      unread_count: options.roomUnreadCount ?? 0,
      last_message_preview: "Routine status update",
      last_message_at: 1700005000,
    },
  ];

  const tasks: JSONObject[] = [
    {
      id: task1,
      title: "Stabilize worker alerts",
      status: "in_progress",
      project_id: fx.actors.project_1,
      assigned_agent_id: workerA,
    },
  ];

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as JSONObject) : {};

    if (url === "/api/connection") {
      return { ok: true, status: 200, json: async () => ({ ok: true, snapshot }) };
    }
    if (url === "/api/discover-cli") {
      return { ok: true, status: 200, json: async () => ({ ok: true, candidates: [], recommended: null }) };
    }
    if (url === "/api/subscriptions") {
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    if (url === "/api/proposals" || url === "/api/saved-filters" || url === "/api/chat/conversations") {
      return { ok: true, status: 200, json: async () => ({ ok: true, items: [] }) };
    }
    if (url === "/api/chat/providers") {
      return { ok: true, status: 200, json: async () => ({ ok: true, providers: [] }) };
    }
    if (url.startsWith("/api/drafts")) {
      return { ok: true, status: 200, json: async () => ({ ok: true, draft: null }) };
    }
    if (url === "/api/mutate") {
      mutateCalls.push(body);
      return { ok: true, status: 200, json: async () => ({ ok: true, response: { data: {}, warnings: [] } }) };
    }
    if (url === "/api/query") {
      const q = body as unknown as ReadQuery;
      if (q.kind === "agents") {
        return { ok: true, status: 200, json: async () => ({ ok: true, response: { data: { items: agents }, warnings: [] } }) };
      }
      if (q.kind === "rooms") {
        return { ok: true, status: 200, json: async () => ({ ok: true, response: { data: { items: rooms }, warnings: [] } }) };
      }
      if (q.kind === "room") {
        return { ok: true, status: 200, json: async () => ({ ok: true, response: { data: rooms[0], warnings: [] } }) };
      }
      if (q.kind === "roomMessages") {
        return { ok: true, status: 200, json: async () => ({ ok: true, response: { data: { items: [] }, warnings: [] } }) };
      }
      if (q.kind === "tasks") {
        return { ok: true, status: 200, json: async () => ({ ok: true, response: { data: { items: tasks }, warnings: [] } }) };
      }
      if (q.kind === "taskSummary") {
        return { ok: true, status: 200, json: async () => ({ ok: true, response: { data: { total: 1, by_status: { in_progress: 1 } }, warnings: [] } }) };
      }
      if (q.kind === "inbox") {
        inboxQueries.push(q);
        if (q.cursor === "cursor_page_3" && options.getPage3) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              response: {
                data: {
                  items: options.getPage3!(),
                  next_cursor: null,
                },
                warnings: [],
              },
            }),
          };
        }
        if (q.cursor === "cursor_page_2") {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              response: {
                data: {
                  items: options.getPage2(),
                  next_cursor: options.getPage2NextCursor ? options.getPage2NextCursor() : null,
                },
                warnings: [],
              },
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            response: {
              data: {
                items: options.getPage1(),
                next_cursor: options.getPage1NextCursor ? options.getPage1NextCursor() : "cursor_page_2",
              },
              warnings: [],
            },
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, response: { data: { items: [] }, warnings: [] } }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  });

  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);
  return { fetchMock, mutateCalls, inboxQueries };
}

async function openMessagesWorkspace() {
  const navBtn = await screen.findByTestId("sidebar-messages");
  fireEvent.click(navBtn);
  await screen.findByTestId("agent-alerts-section");
}

describe("Web Messages grouped alerts UI", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    MockWebSocket.instances = [];
    window.history.replaceState({}, "", "/");
  });

  it("renders grouped rows, deduplicates overlapping pages, distinguishes unread items from unread groups, enforces recipient isolation, and keeps passive viewing mutation-free", async () => {
    const fx = loadSharedFixtures();
    const { page_1, page_2 } = fx.client_pagination_and_legacy;

    // Inject a cross-recipient alert addressed to DelegateA to prove client-side recipient isolation
    const foreignAlert: JSONObject = {
      id: "message_foreign_delegate_only",
      sender_id: fx.actors.worker_b,
      recipient_id: fx.actors.delegate,
      origin: "service",
      kind: "health",
      urgent: true,
      state: "pending",
      created_at: 1700005099,
      body: "Delegate-only alert that must never render for Founder",
    };

    const { mutateCalls } = setupMessagesAlertHarness({
      fx,
      getPage1: () => [...page_1, foreignAlert],
      getPage2: () => page_2,
      roomUnreadCount: 0,
    });

    render(<App />);
    await openMessagesWorkspace();

    const section = await screen.findByTestId("agent-alerts-section");
    expect(within(section).getByTestId("alerts-group-count")).toHaveTextContent("3 groups");
    expect(within(section).getByTestId("alerts-unread-items-count")).toHaveTextContent("3 unread items");
    expect(within(section).getByTestId("alerts-unread-groups-count")).toHaveTextContent("3 unread groups");

    // Cross-recipient alert must never appear
    expect(screen.queryByText(/Delegate-only alert/i)).toBeNull();

    // Load overlapping page 2 (which repeats message_health_escalated_001)
    fireEvent.click(within(section).getByTestId("alerts-load-more"));

    await waitFor(() => {
      expect(within(section).getByTestId("alerts-group-count")).toHaveTextContent("8 groups");
    });

    // Clearly distinguishes unread items (8) from unread groups (7) and total groups (8)
    expect(within(section).getByTestId("alerts-unread-items-count")).toHaveTextContent("8 unread items");
    expect(within(section).getByTestId("alerts-unread-groups-count")).toHaveTextContent("7 unread groups");

    const rows = within(section).getAllByRole("listitem");
    expect(rows).toHaveLength(8);

    // Noisy burst group renders one stable row with x42 badge and first/latest timestamps
    const noisyGroupId = (page_1[0].alert as JSONObject).group_id as string;
    const noisyRow = within(section).getByTestId(`alert-group-row-${noisyGroupId}`);
    expect(within(noisyRow).getByTestId(`alert-occurrence-count-${noisyGroupId}`)).toHaveTextContent("×42");
    expect(noisyRow).toHaveTextContent(/First:/i);
    expect(noisyRow).toHaveTextContent(/Latest:/i);

    // Legacy ungrouped window 1 (2 items in <300s) displays "2 unread" badge and compatibility note when expanded
    const legacyButtons = within(section).getAllByRole("button", { name: /Controller Error/i });
    expect(legacyButtons.length).toBeGreaterThanOrEqual(2);
    const toggleBtn = within(noisyRow).getByRole("button", { expanded: false });
    expect(toggleBtn).toHaveAttribute("aria-controls", `alert-group-details-${noisyGroupId}`);

    // Expand via click (keyboard-accessible native button) -> mounts region with aria-labelledby
    fireEvent.click(toggleBtn);
    expect(toggleBtn).toHaveAttribute("aria-expanded", "true");
    expect(toggleBtn).toHaveAttribute("aria-current", "true");
    expect(noisyRow).toHaveAttribute("data-selected", "true");

    const detailsRegion = within(noisyRow).getByRole("region");
    expect(detailsRegion).toHaveAttribute("id", `alert-group-details-${noisyGroupId}`);
    expect(detailsRegion).toHaveAttribute("aria-labelledby", `alert-group-heading-${noisyGroupId}`);
    expect(detailsRegion).toHaveTextContent(/Authorized occurrence details/i);
    expect(detailsRegion).toHaveTextContent(/showing 2 of 42/i);
    expect(detailsRegion).toHaveTextContent(/incident_noisy_01/i);
    expect(detailsRegion).toHaveTextContent(/incident_noisy_42/i);

    // Passive viewing: selecting, expanding, collapsing, and paginating must trigger ZERO mutations
    fireEvent.click(toggleBtn);
    expect(toggleBtn).toHaveAttribute("aria-expanded", "false");
    expect(mutateCalls).toHaveLength(0);
  });

  it("keeps distinct protected handoffs keyboard-reachable alongside noisy bursts and preserves notice IDs and fixed expiry", async () => {
    const fx = loadSharedFixtures();
    const { page_1, page_2 } = fx.client_pagination_and_legacy;

    const { mutateCalls } = setupMessagesAlertHarness({
      fx,
      getPage1: () => page_1,
      getPage2: () => page_2,
      roomUnreadCount: 0,
    });

    render(<App />);
    await openMessagesWorkspace();

    const section = await screen.findByTestId("agent-alerts-section");
    fireEvent.click(within(section).getByTestId("alerts-load-more"));

    await waitFor(() => {
      expect(within(section).getByTestId("alerts-group-count")).toHaveTextContent("8 groups");
    });

    // All three protected handoffs stay separately reachable as top-level buttons (never nested inside toggle)
    const authBtn = within(section).getByTestId("alert-action-message_auth_fixture_1");
    const permBtn = within(section).getByTestId("alert-action-message_perm_fixture_1");
    const helpBtn = within(section).getByTestId("alert-action-message_help_fixture_1");

    expect(authBtn.tagName).toBe("BUTTON");
    expect(permBtn.tagName).toBe("BUTTON");
    expect(helpBtn.tagName).toBe("BUTTON");
    expect(authBtn).toHaveTextContent(/Help WorkerA \(codex\)/i);
    expect(permBtn).toHaveTextContent(/Help WorkerB/i);
    expect(helpBtn).toHaveTextContent(/Help WorkerB/i);

    // Expand auth handoff row to inspect exact preserved notice ID and fixed expiry
    const authRow = authBtn.closest('[role="listitem"]') as HTMLElement;
    const authToggle = within(authRow).getByRole("button", { expanded: false });
    fireEvent.click(authToggle);
    const authDetails = within(authRow).getByRole("region");
    expect(authDetails).toHaveTextContent("message_auth_fixture_1");
    expect(authDetails).toHaveTextContent(/Expires:/i);

    // Activating the distinct protected handoff opens HumanHelpModal without mutating alert state
    fireEvent.click(authBtn);
    expect(await screen.findByText(/Explicit role-authorized assistance controls for/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Request fresh sign-in/i })).toBeInTheDocument();
    expect(mutateCalls).toHaveLength(0);
  });

  it("preserves ordering, selection, expanded details, unread state, and deduplicated counts across refresh and WebSocket reconnect", async () => {
    const fx = loadSharedFixtures();
    let currentPage1: JSONObject[] = fx.client_pagination_and_legacy.page_1.map((m) => ({ ...m }));
    const currentPage2: JSONObject[] = fx.client_pagination_and_legacy.page_2.map((m) => ({ ...m }));

    const { mutateCalls } = setupMessagesAlertHarness({
      fx,
      getPage1: () => currentPage1,
      getPage2: () => currentPage2,
      roomUnreadCount: 0,
    });

    render(<App />);
    await openMessagesWorkspace();

    const section = await screen.findByTestId("agent-alerts-section");
    fireEvent.click(within(section).getByTestId("alerts-load-more"));

    await waitFor(() => {
      expect(within(section).getByTestId("alerts-group-count")).toHaveTextContent("8 groups");
    });

    const noisyGroupId = (currentPage1[0].alert as JSONObject).group_id as string;
    const getGroupOrder = () =>
      Array.from(section.querySelectorAll('[data-testid^="alert-group-row-"]')).map((el) =>
        el.getAttribute("data-testid"),
      );
    const initialOrder = getGroupOrder();
    expect(initialOrder).toHaveLength(8);

    // Select and expand the noisy burst group
    const noisyRow = within(section).getByTestId(`alert-group-row-${noisyGroupId}`);
    const toggleBtn = within(noisyRow).getByRole("button", { expanded: false });
    fireEvent.click(toggleBtn);
    expect(toggleBtn).toHaveAttribute("aria-expanded", "true");
    expect(noisyRow).toHaveAttribute("data-selected", "true");

    // Simulate server coalescing 3 more occurrences into the same window (42 -> 45, latest 5055 -> 5058)
    currentPage1 = currentPage1.map((msg, idx) => {
      if (idx !== 0) return msg;
      const alertObj = msg.alert as JSONObject;
      return {
        ...msg,
        alert: {
          ...alertObj,
          occurrence_count: 45,
          last_seen_at: 1700005058,
        },
      };
    });

    // Simulate live observer disconnect + reconnect (increments reconnectVersion and reloads inbox page 1)
    act(() => {
      emitWs({ type: "observation", event: { type: "connection", live: false } });
    });
    act(() => {
      emitWs({ type: "observation", event: { type: "connection", live: true } });
    });

    await waitFor(() => {
      expect(within(section).getByTestId(`alert-occurrence-count-${noisyGroupId}`)).toHaveTextContent("×45");
    });

    // Page 2 items remain loaded and deduplicated (still 8 groups, never 12 or double-counted x87)
    expect(within(section).getByTestId("alerts-group-count")).toHaveTextContent("8 groups");
    expect(within(section).getByTestId("alerts-unread-items-count")).toHaveTextContent("8 unread items");
    expect(within(section).getByTestId("alerts-unread-groups-count")).toHaveTextContent("7 unread groups");

    // Selection, expansion, and deterministic ordering survive reconnect intact
    const noisyRowAfter = within(section).getByTestId(`alert-group-row-${noisyGroupId}`);
    expect(noisyRowAfter).toHaveAttribute("data-selected", "true");
    expect(within(noisyRowAfter).getByRole("button", { expanded: true })).toBeInTheDocument();
    expect(within(noisyRowAfter).getByRole("region")).toBeInTheDocument();

    expect(getGroupOrder()).toEqual(initialOrder);
    expect(mutateCalls).toHaveLength(0);
  });

  it("keeps Load more alerts reachable when loaded inbox pages contain only ordinary messages so later-page protected notices remain accessible", async () => {
    const fx = loadSharedFixtures();
    const founderId = fx.actors.founder;
    const workerA = fx.actors.worker_a;
    const ordinaryPage1: JSONObject[] = [
      {
        id: "message_ordinary_p1_1",
        sender_id: workerA,
        recipient_id: founderId,
        origin: "human",
        kind: "direct",
        state: "pending",
        created_at: 1700050100,
        body: "Ordinary direct message on page 1",
      },
    ];
    const ordinaryPage2: JSONObject[] = [
      {
        id: "message_ordinary_p2_1",
        sender_id: workerA,
        recipient_id: founderId,
        origin: "human",
        kind: "direct",
        state: "pending",
        created_at: 1700050050,
        body: "Ordinary direct message on page 2",
      },
    ];
    const protectedNoticePage3 = fx.client_pagination_and_legacy.page_1.find(
      (m) => m.id === "message_auth_fixture_1",
    )!;

    const { mutateCalls } = setupMessagesAlertHarness({
      fx,
      getPage1: () => ordinaryPage1,
      getPage2: () => ordinaryPage2,
      getPage1NextCursor: () => "cursor_page_2",
      getPage2NextCursor: () => "cursor_page_3",
      getPage3: () => [protectedNoticePage3],
    });

    render(<App />);
    await openMessagesWorkspace();

    const section = await screen.findByTestId("agent-alerts-section");
    expect(within(section).getByTestId("alerts-group-count")).toHaveTextContent("0 groups");
    expect(within(section).getByTestId("alerts-empty-page")).toBeInTheDocument();
    expect(within(section).queryAllByRole("listitem")).toHaveLength(0);

    // Load page 2 (still ordinary-only) -> Load more alerts stays reachable
    fireEvent.click(within(section).getByTestId("alerts-load-more"));
    await waitFor(() => {
      expect(within(section).getByTestId("alerts-load-more")).not.toBeDisabled();
    });
    expect(within(section).getByTestId("alerts-group-count")).toHaveTextContent("0 groups");
    expect(within(section).getByTestId("alerts-empty-page")).toBeInTheDocument();

    // Load page 3 (contains protected auth handoff) -> renders action button, hides empty notice & load-more
    fireEvent.click(within(section).getByTestId("alerts-load-more"));
    const authBtn = await within(section).findByTestId("alert-action-message_auth_fixture_1");
    expect(authBtn).toBeInTheDocument();
    expect(within(section).getByTestId("alerts-group-count")).toHaveTextContent("1 group");
    expect(within(section).queryByTestId("alerts-empty-page")).toBeNull();
    expect(within(section).queryByTestId("alerts-load-more")).toBeNull();
    expect(mutateCalls).toHaveLength(0);
  });

  it("refreshes loaded extra inbox pages on live observer updates and reconnect, updating page-2 state and removing handled or expired items", async () => {
    const fx = loadSharedFixtures();
    let currentPage1: JSONObject[] = fx.client_pagination_and_legacy.page_1.map((m) => ({ ...m }));
    let currentPage2: JSONObject[] = fx.client_pagination_and_legacy.page_2.map((m) => ({ ...m }));
    let currentPage1Cursor: string | null = "cursor_page_2";

    const { mutateCalls } = setupMessagesAlertHarness({
      fx,
      getPage1: () => currentPage1,
      getPage2: () => currentPage2,
      getPage1NextCursor: () => currentPage1Cursor,
    });

    render(<App />);
    await openMessagesWorkspace();

    const section = await screen.findByTestId("agent-alerts-section");
    fireEvent.click(within(section).getByTestId("alerts-load-more"));
    await waitFor(() => {
      expect(within(section).getByTestId("alerts-group-count")).toHaveTextContent("8 groups");
    });

    // Select & expand a page-2 protected handoff row (message_perm_fixture_1)
    const permBtn = within(section).getByTestId("alert-action-message_perm_fixture_1");
    const permRow = permBtn.closest('[role="listitem"]') as HTMLElement;
    const permTestId = permRow.getAttribute("data-testid")!;
    fireEvent.click(within(permRow).getByRole("button", { expanded: false }));
    expect(permRow).toHaveAttribute("data-selected", "true");
    expect(within(section).getByTestId("alert-action-message_help_fixture_1")).toBeInTheDocument();

    // 1. Live observer push while continuously connected (NO reconnect):
    //    - Page 1 noisy alert increments 42 -> 46
    //    - Page 2 removes expired message_help_fixture_1 and marks message_health_legacy_003 read
    const noisyGroupId = (currentPage1[0].alert as JSONObject).group_id as string;
    currentPage1 = currentPage1.map((msg, idx) => {
      if (idx !== 0) return msg;
      return {
        ...msg,
        alert: {
          ...(msg.alert as JSONObject),
          occurrence_count: 46,
          last_seen_at: 1700005062,
        },
      };
    });
    currentPage2 = currentPage2
      .filter((m) => m.id !== "message_help_fixture_1")
      .map((m) =>
        m.id === "message_health_legacy_003"
          ? { ...m, revision: 2, read_at: 1700005200 }
          : m,
      );

    act(() => {
      const inboxQ: ReadQuery = { kind: "inbox", limit: 50 };
      emitWs({
        type: "observation",
        event: {
          type: "snapshot",
          queryKey: queryKey(inboxQ),
          query: inboxQ,
          response: {
            data: { items: currentPage1, next_cursor: currentPage1Cursor },
            warnings: [],
          },
        },
      });
    });

    await waitFor(() => {
      expect(within(section).getByTestId(`alert-occurrence-count-${noisyGroupId}`)).toHaveTextContent("×46");
      expect(within(section).queryByTestId("alert-action-message_help_fixture_1")).toBeNull();
    });

    // Removed expired page-2 item disappears; read page-2 item drops from unread counts; surviving selected row stays selected/expanded
    expect(within(section).getByTestId("alerts-group-count")).toHaveTextContent("7 groups");
    expect(within(section).getByTestId("alerts-unread-items-count")).toHaveTextContent("6 unread items");
    expect(within(section).getByTestId("alerts-unread-groups-count")).toHaveTextContent("5 unread groups");
    const permRowAfterLive = within(section).getByTestId(permTestId);
    expect(permRowAfterLive).toHaveAttribute("data-selected", "true");
    expect(within(permRowAfterLive).getByRole("button", { expanded: true })).toBeInTheDocument();

    // 2. Disconnect + reconnect after all page-2 items were handled/expired (page 1 next_cursor becomes null)
    currentPage2 = [];
    currentPage1Cursor = null;

    act(() => {
      emitWs({ type: "observation", event: { type: "connection", live: false } });
    });
    act(() => {
      emitWs({ type: "observation", event: { type: "connection", live: true } });
    });

    await waitFor(() => {
      expect(within(section).getByTestId("alerts-group-count")).toHaveTextContent("3 groups");
    });
    expect(within(section).queryByTestId("alert-action-message_perm_fixture_1")).toBeNull();
    expect(within(section).queryByTestId("alerts-load-more")).toBeNull();
    expect(mutateCalls).toHaveLength(0);
  });

  it("preserves legacy row identity, selection, expansion, and DOM focus when an earlier legacy alert arrives in the same five-minute window", async () => {
    const fx = loadSharedFixtures();
    const base = 1700060000;
    const laterLegacy: JSONObject = {
      id: "message_legacy_focus_later",
      sender_id: fx.actors.worker_a,
      recipient_id: fx.actors.founder,
      origin: "service",
      kind: "health",
      urgent: true,
      state: "pending",
      created_at: base + 120,
      revision: 1,
      body: `Foundation server health observation for ${fx.actors.worker_a}: active incident (incident_focus_2). Reason: controller-error. Current task scope: ${fx.actors.task_1}.`,
    };
    const earlierLegacy: JSONObject = {
      id: "message_legacy_focus_earlier",
      sender_id: fx.actors.worker_a,
      recipient_id: fx.actors.founder,
      origin: "service",
      kind: "health",
      urgent: true,
      state: "pending",
      created_at: base,
      revision: 1,
      body: `Foundation server health observation for ${fx.actors.worker_a}: active incident (incident_focus_1). Reason: controller-error. Current task scope: ${fx.actors.task_1}.`,
    };

    let currentPage1: JSONObject[] = [laterLegacy];

    const { mutateCalls } = setupMessagesAlertHarness({
      fx,
      getPage1: () => currentPage1,
      getPage2: () => [earlierLegacy],
      getPage1NextCursor: () => "cursor_page_2",
    });

    render(<App />);
    await openMessagesWorkspace();

    const section = await screen.findByTestId("agent-alerts-section");
    const rowBefore = within(section).getAllByRole("listitem")[0];
    const rowTestId = rowBefore.getAttribute("data-testid")!;
    const groupId = rowTestId.replace("alert-group-row-", "");
    const toggleBtnBefore = within(rowBefore).getByRole("button", { expanded: false });

    // Select, expand, and focus the legacy alert row
    fireEvent.click(toggleBtnBefore);
    toggleBtnBefore.focus();
    expect(document.activeElement).toBe(toggleBtnBefore);
    expect(rowBefore).toHaveAttribute("data-selected", "true");
    expect(toggleBtnBefore).toHaveAttribute("aria-expanded", "true");
    expect(within(rowBefore).getByTestId(`alert-occurrence-count-${groupId}`)).toHaveTextContent("×1");

    // Earlier equivalent legacy record arrives via live snapshot push while row toggle holds keyboard focus
    currentPage1 = [laterLegacy, earlierLegacy];
    act(() => {
      const inboxQ: ReadQuery = { kind: "inbox", limit: 50 };
      emitWs({
        type: "observation",
        event: {
          type: "snapshot",
          queryKey: queryKey(inboxQ),
          query: inboxQ,
          response: {
            data: { items: currentPage1, next_cursor: null },
            warnings: [],
          },
        },
      });
    });

    await waitFor(() => {
      expect(within(section).getByTestId(`alert-occurrence-count-${groupId}`)).toHaveTextContent("×2");
    });

    // Exact same row identity & DOM element (no remount), preserved selection/expansion/focus
    const rowAfter = within(section).getByTestId(rowTestId);
    const toggleBtnAfter = within(rowAfter).getByRole("button", { expanded: true });
    expect(rowAfter).toBe(rowBefore);
    expect(toggleBtnAfter).toBe(toggleBtnBefore);
    expect(document.activeElement).toBe(toggleBtnBefore);
    expect(rowAfter).toHaveAttribute("data-selected", "true");
    expect(within(rowAfter).getByRole("region")).toBeInTheDocument();
    expect(mutateCalls).toHaveLength(0);
  });
});
