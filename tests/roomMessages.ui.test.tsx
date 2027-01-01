import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { queryKey } from "../shared/commands";
import type { ConnectionSnapshot, JSONObject, ReadQuery } from "../shared/types";
import { AppProvider } from "../src/state/AppContext";
import { MessagesWorkspace } from "../src/workspaces/MessagesWorkspace";

const FOUNDER_ID = "agent_11111111111111111111111111111111";
const WORKER_ID = "agent_22222222222222222222222222222222";
const ROOM_A_ID = "room_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const ROOM_B_ID = "room_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function buildSnapshot(): ConnectionSnapshot {
  return {
    connected: true,
    preview: false,
    settings: { executable: "/usr/bin/agent-cli", configuration: "" },
    availableCommands: ["room", "message", "agent"],
    unresolvedCount: 0,
    binding: {
      instance_id: "inst_room_pagination",
      agent_id: FOUNDER_ID,
      device_id: "dev_founder",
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

function emitWs(payload: unknown): void {
  for (const ws of MockWebSocket.instances) {
    ws.emit(payload);
  }
}

function makeRoomMessages(roomId: string, label: string, count: number, baseTime = 1798000000): JSONObject[] {
  const tag = roomId.slice(5, 9);
  return Array.from({ length: count }, (_, idx) => {
    const num = idx + 1;
    const pad = String(num).padStart(2, "0");
    return {
      id: `rmsg_${tag}_${String(num).padStart(4, "0")}`,
      room_id: roomId,
      sender_id: num % 2 === 0 ? WORKER_ID : FOUNDER_ID,
      body: `${label} msg ${pad}`,
      created_at: baseTime + num,
      read_by: [FOUNDER_ID, WORKER_ID],
      revision: 1,
    };
  });
}

function okResponse(data: unknown): Response {
  return new Response(
    JSON.stringify({ ok: true, response: { data, warnings: [] } }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

function errResponse(status: number, code: string, message: string): Response {
  return new Response(
    JSON.stringify({ ok: false, error: { code, message, retryable: status >= 500 } }),
    { status, headers: { "Content-Type": "application/json" } },
  );
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function installTimelineGeometry(timeline: HTMLElement, rowHeight = 80, clientHeight = 500) {
  Object.defineProperty(timeline, "clientHeight", {
    configurable: true,
    get: () => clientHeight,
  });
  Object.defineProperty(timeline, "scrollHeight", {
    configurable: true,
    get: () => timeline.querySelectorAll("[data-message-id]").length * rowHeight,
  });
}

function getRenderedBubbleBodies(timeline: HTMLElement): string[] {
  return Array.from(timeline.querySelectorAll<HTMLElement>("[data-message-id]")).map(
    (node) => node.textContent ?? "",
  );
}

function getRenderedBubbleIds(timeline: HTMLElement): string[] {
  return Array.from(timeline.querySelectorAll<HTMLElement>("[data-message-id]")).map(
    (node) => node.getAttribute("data-message-id") ?? "",
  );
}

interface RoomHarnessOptions {
  rooms: JSONObject[];
  onRoomMessagesQuery: (q: ReadQuery) => Promise<Response> | Response;
}

function installMockBackend(options: RoomHarnessOptions) {
  const snapshot = buildSnapshot();
  const roomMessageCalls: ReadQuery[] = [];

  vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/connection") {
        return new Response(JSON.stringify({ ok: true, snapshot }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/subscriptions") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url === "/api/proposals" || url === "/api/saved-filters" || url === "/api/chat/conversations") {
        return new Response(JSON.stringify({ ok: true, items: [] }), { status: 200 });
      }
      if (url === "/api/chat/providers") {
        return new Response(JSON.stringify({ ok: true, providers: [] }), { status: 200 });
      }
      if (url === "/api/query") {
        const q = JSON.parse(String(init?.body ?? "{}")) as ReadQuery;
        switch (q.kind) {
          case "agents":
            return okResponse({
              items: [
                { id: FOUNDER_ID, name: "SimFounder", founder: true, active: true, mode: "manual" },
                { id: WORKER_ID, name: "SimWorker", founder: false, active: true, mode: "ai" },
              ],
            });
          case "projects":
          case "tasks":
          case "mentions":
          case "files":
          case "publications":
          case "inbox":
            return okResponse({ items: [] });
          case "taskSummary":
            return okResponse({ total: 0, by_status: {} });
          case "work":
            return okResponse({ active: false });
          case "rooms":
            return okResponse({ items: options.rooms });
          case "room": {
            const found = options.rooms.find((r) => r.id === q.id);
            return found ? okResponse(found) : errResponse(404, "not-found", "Room not found.");
          }
          case "roomMessages":
            roomMessageCalls.push(q);
            return await options.onRoomMessagesQuery(q);
          default:
            return okResponse({});
        }
      }
      return errResponse(404, "not-found", `Unhandled ${url}`);
    }),
  );

  return { roomMessageCalls };
}

describe("MessagesWorkspace room history pagination UI", () => {
  afterEach(() => {
    cleanup();
    MockWebSocket.instances = [];
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("loads 56 seeded messages in pages of 50 and 6 in order without duplicates, preserves scroll position, and stops at exhaustion", async () => {
    const msgsA = makeRoomMessages(ROOM_A_ID, "P7 history", 56);
    const page1Items = [...msgsA.slice(6)].reverse(); // 56..7 (50)
    const page2Items = [...msgsA.slice(0, 6)].reverse(); // 6..1 (6)

    const { roomMessageCalls } = installMockBackend({
      rooms: [
        {
          id: ROOM_A_ID,
          kind: "group",
          name: "Pass 7 History Room",
          member_ids: [FOUNDER_ID, WORKER_ID],
          unread_count: 0,
          last_message_at: 1798000056,
          last_message_preview: "P7 history msg 56",
        },
      ],
      onRoomMessagesQuery: (q) => {
        if (!q.cursor) {
          return okResponse({ items: page1Items, next_cursor: "cursor_p7_page2" });
        }
        if (q.cursor === "cursor_p7_page2") {
          return okResponse({ items: page2Items });
        }
        return errResponse(400, "invalid", `Unexpected cursor ${q.cursor}`);
      },
    });

    render(
      <AppProvider>
        <MessagesWorkspace />
      </AppProvider>,
    );

    const timeline = await screen.findByTestId("room-messages-timeline");
    await within(timeline).findByText("P7 history msg 56");
    installTimelineGeometry(timeline, 80, 500);

    // Initial page renders newest 50 only (msg 07 .. msg 56)
    expect(getRenderedBubbleIds(timeline)).toHaveLength(50);
    expect(within(timeline).queryByText("P7 history msg 01")).toBeNull();
    expect(within(timeline).getByText("P7 history msg 07")).toBeInTheDocument();

    // User scrolls near top before clicking Load older messages
    timeline.scrollTop = 120;
    const loadOlderBtn = screen.getByTestId("room-history-load-older");
    expect(loadOlderBtn).toHaveTextContent("Load older messages");

    fireEvent.click(loadOlderBtn);

    await screen.findByText("P7 history msg 01");
    await waitFor(() => {
      expect(screen.getByTestId("room-history-exhausted")).toBeInTheDocument();
    });

    // All 56 messages present in exact chronological order (01 -> 56), zero duplicates
    const ids = getRenderedBubbleIds(timeline);
    expect(ids).toHaveLength(56);
    expect(new Set(ids).size).toBe(56);
    expect(ids).toEqual(msgsA.map((m) => String(m.id)));

    const bodies = getRenderedBubbleBodies(timeline);
    expect(bodies[0]).toContain("P7 history msg 01");
    expect(bodies[55]).toContain("P7 history msg 56");

    // Scroll position preserved: 120 + (6 prepended * 80px) = 600 (NOT yanked to bottom 3980!)
    expect(timeline.scrollTop).toBe(600);

    // Stopped at exhaustion: Load older button removed, no further cursor queries issued
    expect(screen.queryByTestId("room-history-load-older")).toBeNull();
    expect(screen.getByTestId("room-history-exhausted")).toHaveTextContent(
      "Beginning of room history (56 messages loaded)",
    );
    const cursorCalls = roomMessageCalls.filter((c) => Boolean(c.cursor));
    expect(cursorCalls).toEqual([
      { kind: "roomMessages", id: ROOM_A_ID, cursor: "cursor_p7_page2", limit: 50 },
    ]);
  });

  it("retries after an older-page failure using the exact failed cursor and completes cleanly", async () => {
    const msgsA = makeRoomMessages(ROOM_A_ID, "Retry room", 56);
    const page1Items = [...msgsA.slice(6)].reverse();
    const page2Items = [...msgsA.slice(0, 6)].reverse();
    let page2Attempts = 0;

    const { roomMessageCalls } = installMockBackend({
      rooms: [
        {
          id: ROOM_A_ID,
          kind: "group",
          name: "Retry Room",
          member_ids: [FOUNDER_ID, WORKER_ID],
          unread_count: 0,
          last_message_at: 1798000056,
        },
      ],
      onRoomMessagesQuery: (q) => {
        if (!q.cursor) {
          return okResponse({ items: page1Items, next_cursor: "cursor_retry_p2" });
        }
        if (q.cursor === "cursor_retry_p2") {
          page2Attempts += 1;
          if (page2Attempts === 1) {
            return errResponse(500, "unavailable", "Temporary storage outage while fetching older messages.");
          }
          return okResponse({ items: page2Items, next_cursor: null });
        }
        return errResponse(400, "invalid", "Unknown cursor");
      },
    });

    render(
      <AppProvider>
        <MessagesWorkspace />
      </AppProvider>,
    );

    await screen.findByText("Retry room msg 56");
    const timeline = screen.getByTestId("room-messages-timeline");
    installTimelineGeometry(timeline, 80, 500);
    timeline.scrollTop = 90;

    fireEvent.click(screen.getByTestId("room-history-load-older"));

    // Error banner appears while existing 50 messages remain intact
    await screen.findByTestId("room-history-older-error");
    expect(screen.getByTestId("room-history-older-error")).toHaveTextContent(
      "Temporary storage outage while fetching older messages.",
    );
    expect(getRenderedBubbleIds(timeline)).toHaveLength(50);
    expect(timeline.scrollTop).toBe(90);

    // Retry uses the exact failed cursor
    fireEvent.click(screen.getByTestId("room-history-retry-older"));
    await screen.findByText("Retry room msg 01");
    await waitFor(() => {
      expect(screen.getByTestId("room-history-exhausted")).toBeInTheDocument();
    });

    expect(screen.queryByTestId("room-history-older-error")).toBeNull();
    expect(getRenderedBubbleIds(timeline)).toEqual(msgsA.map((m) => String(m.id)));
    expect(timeline.scrollTop).toBe(90 + 6 * 80);

    const cursorCalls = roomMessageCalls.filter((c) => Boolean(c.cursor));
    expect(cursorCalls).toHaveLength(2);
    expect(cursorCalls.every((c) => c.cursor === "cursor_retry_p2")).toBe(true);
  });

  it("handles overlapping page-1 refresh during loading and after exhaustion without losing messages, duplicating, or jumping scroll", async () => {
    const msgsA = makeRoomMessages(ROOM_A_ID, "Overlap room", 58);
    const initialPage1 = [...msgsA.slice(6, 56)].reverse(); // 56..7 (50)
    const olderPage2 = [...msgsA.slice(0, 6)].reverse(); // 6..1 (6)
    const refreshDuringLoad = [...msgsA.slice(7, 57)].reverse(); // 57..8 (50, drops msg 7 from top page!)
    const refreshAfterExhaustion = [...msgsA.slice(8, 58)].reverse(); // 58..9 (50)
    const deferredPage2 = createDeferred<Response>();

    installMockBackend({
      rooms: [
        {
          id: ROOM_A_ID,
          kind: "group",
          name: "Overlap Room",
          member_ids: [FOUNDER_ID, WORKER_ID],
          unread_count: 0,
          last_message_at: 1798000056,
        },
      ],
      onRoomMessagesQuery: (q) => {
        if (!q.cursor) {
          return okResponse({ items: initialPage1, next_cursor: "cursor_overlap_p2" });
        }
        if (q.cursor === "cursor_overlap_p2") {
          return deferredPage2.promise;
        }
        return errResponse(400, "invalid", `Unexpected cursor ${q.cursor}`);
      },
    });

    render(
      <AppProvider>
        <MessagesWorkspace />
      </AppProvider>,
    );

    await screen.findByText("Overlap room msg 56");
    const timeline = screen.getByTestId("room-messages-timeline");
    installTimelineGeometry(timeline, 80, 500);
    timeline.scrollTop = 140;

    // Start loading older page 2 (remains in flight)
    fireEvent.click(screen.getByTestId("room-history-load-older"));
    await waitFor(() => {
      expect(screen.getByTestId("room-history-load-older")).toBeDisabled();
    });

    // Overlapping live page-1 refresh arrives while page 2 is still in flight
    const page1Query: ReadQuery = { kind: "roomMessages", id: ROOM_A_ID };
    act(() => {
      emitWs({
        type: "observation",
        event: {
          type: "snapshot",
          queryKey: queryKey(page1Query),
          query: page1Query,
          response: {
            data: { items: refreshDuringLoad, next_cursor: "cursor_refresh_newer" },
            warnings: [],
          },
        },
      });
    });

    await screen.findByText("Overlap room msg 57");
    // Message 07 was retained even though it fell off page 1; scroll did NOT yank to bottom!
    expect(screen.getByText("Overlap room msg 07")).toBeInTheDocument();
    expect(getRenderedBubbleIds(timeline)).toHaveLength(51);
    expect(timeline.scrollTop).toBe(140);
    expect(screen.getByTestId("room-history-load-older")).toBeDisabled();

    // Now resolve the in-flight page 2 response
    await act(async () => {
      deferredPage2.resolve(okResponse({ items: olderPage2, next_cursor: null }));
    });

    await screen.findByText("Overlap room msg 01");
    await waitFor(() => {
      expect(screen.getByTestId("room-history-exhausted")).toBeInTheDocument();
    });

    // All 57 messages in chronological order, zero duplicates, scroll preserved at 140 + 6*80 = 620
    expect(getRenderedBubbleIds(timeline)).toEqual(msgsA.slice(0, 57).map((m) => String(m.id)));
    expect(timeline.scrollTop).toBe(140 + 6 * 80);
    expect(screen.queryByTestId("room-history-load-older")).toBeNull();

    // Another page-1 refresh arrives AFTER exhaustion with msg 58 and a non-null cursor
    act(() => {
      emitWs({
        type: "observation",
        event: {
          type: "snapshot",
          queryKey: queryKey(page1Query),
          query: page1Query,
          response: {
            data: { items: refreshAfterExhaustion, next_cursor: "cursor_after_exhaustion" },
            warnings: [],
          },
        },
      });
    });

    await screen.findByText("Overlap room msg 58");
    expect(getRenderedBubbleIds(timeline)).toEqual(msgsA.map((m) => String(m.id)));
    expect(screen.queryByTestId("room-history-load-older")).toBeNull();
    expect(screen.getByTestId("room-history-exhausted")).toBeInTheDocument();
    // Still scrolled up reading earlier history: must NOT yank to bottom
    expect(timeline.scrollTop).toBe(140 + 6 * 80);
  });

  it("switches rooms during older-page loading without mixing histories across concurrent room loads", async () => {
    const msgsA = makeRoomMessages(ROOM_A_ID, "RoomA", 56, 1798000000);
    const msgsB = makeRoomMessages(ROOM_B_ID, "RoomB", 56, 1798100000);
    const deferredA = createDeferred<Response>();
    const deferredB = createDeferred<Response>();

    installMockBackend({
      rooms: [
        {
          id: ROOM_A_ID,
          kind: "group",
          name: "Alpha Room",
          member_ids: [FOUNDER_ID, WORKER_ID],
          unread_count: 0,
          last_message_at: 1798000056,
        },
        {
          id: ROOM_B_ID,
          kind: "group",
          name: "Beta Room",
          member_ids: [FOUNDER_ID, WORKER_ID],
          unread_count: 0,
          last_message_at: 1798100056,
        },
      ],
      onRoomMessagesQuery: (q) => {
        if (q.id === ROOM_A_ID) {
          if (!q.cursor) {
            return okResponse({ items: [...msgsA.slice(6)].reverse(), next_cursor: "cursor_room_a_p2" });
          }
          if (q.cursor === "cursor_room_a_p2") return deferredA.promise;
        }
        if (q.id === ROOM_B_ID) {
          if (!q.cursor) {
            return okResponse({ items: [...msgsB.slice(6)].reverse(), next_cursor: "cursor_room_b_p2" });
          }
          if (q.cursor === "cursor_room_b_p2") return deferredB.promise;
        }
        return errResponse(400, "invalid", `Unexpected query for ${q.id} cursor=${q.cursor}`);
      },
    });

    render(
      <AppProvider>
        <MessagesWorkspace />
      </AppProvider>,
    );

    // Room A loads initially
    await screen.findByText("RoomA msg 56");
    const timeline = screen.getByTestId("room-messages-timeline");
    installTimelineGeometry(timeline, 80, 500);
    expect(getRenderedBubbleIds(timeline)).toHaveLength(50);

    // Trigger Room A older-page load (held in flight)
    fireEvent.click(screen.getByTestId("room-history-load-older"));
    await waitFor(() => {
      expect(screen.getByTestId("room-history-load-older")).toBeDisabled();
    });

    // Switch to Room B while Room A's older page is still in flight
    fireEvent.click(screen.getByRole("button", { name: /Beta Room/i }));
    await screen.findByText("RoomB msg 56");

    // Room B immediately shows ONLY Room B's 50 messages and an enabled Load older button
    expect(getRenderedBubbleIds(timeline)).toEqual(msgsB.slice(6).map((m) => String(m.id)));
    expect(screen.queryByText(/RoomA msg/)).toBeNull();
    expect(screen.getByTestId("room-history-load-older")).toBeEnabled();

    // Scroll Room B up and trigger Room B older-page load (held in flight)
    timeline.scrollTop = 100;
    fireEvent.click(screen.getByTestId("room-history-load-older"));
    await waitFor(() => {
      expect(screen.getByTestId("room-history-load-older")).toBeDisabled();
    });

    // Resolve Room A FIRST while user is viewing Room B
    await act(async () => {
      deferredA.resolve(okResponse({ items: [...msgsA.slice(0, 6)].reverse(), next_cursor: null }));
    });

    // Room B must remain completely isolated: zero Room A messages, scroll untouched, still loading B
    expect(getRenderedBubbleIds(timeline)).toEqual(msgsB.slice(6).map((m) => String(m.id)));
    expect(screen.queryByText(/RoomA msg/)).toBeNull();
    expect(timeline.scrollTop).toBe(100);
    expect(screen.getByTestId("room-history-load-older")).toBeDisabled();

    // Now resolve Room B
    await act(async () => {
      deferredB.resolve(okResponse({ items: [...msgsB.slice(0, 6)].reverse(), next_cursor: null }));
    });

    await screen.findByText("RoomB msg 01");
    await waitFor(() => {
      expect(screen.getByTestId("room-history-exhausted")).toBeInTheDocument();
    });
    expect(getRenderedBubbleIds(timeline)).toEqual(msgsB.map((m) => String(m.id)));
    expect(screen.queryByText(/RoomA msg/)).toBeNull();
    expect(timeline.scrollTop).toBe(100 + 6 * 80);

    // Switch back to Room A: Room A has all 56 of its own messages, zero Room B messages
    fireEvent.click(screen.getByRole("button", { name: /Alpha Room/i }));
    await screen.findByText("RoomA msg 01");
    expect(getRenderedBubbleIds(timeline)).toEqual(msgsA.map((m) => String(m.id)));
    expect(screen.queryByText(/RoomB msg/)).toBeNull();
    expect(screen.getByTestId("room-history-exhausted")).toBeInTheDocument();
  });

  it("isolates a failed in-flight older-page request to its original room after switching rooms", async () => {
    const msgsA = makeRoomMessages(ROOM_A_ID, "FailRoomA", 56, 1798000000);
    const msgsB = makeRoomMessages(ROOM_B_ID, "HealthyRoomB", 8, 1798100000);
    const deferredA = createDeferred<Response>();
    let aOlderAttempts = 0;

    installMockBackend({
      rooms: [
        {
          id: ROOM_A_ID,
          kind: "group",
          name: "Alpha Room",
          member_ids: [FOUNDER_ID, WORKER_ID],
          unread_count: 0,
          last_message_at: 1798000056,
        },
        {
          id: ROOM_B_ID,
          kind: "group",
          name: "Beta Room",
          member_ids: [FOUNDER_ID, WORKER_ID],
          unread_count: 0,
          last_message_at: 1798100008,
        },
      ],
      onRoomMessagesQuery: (q) => {
        if (q.id === ROOM_A_ID) {
          if (!q.cursor) {
            return okResponse({ items: [...msgsA.slice(6)].reverse(), next_cursor: "cursor_a_fail" });
          }
          if (q.cursor === "cursor_a_fail") {
            aOlderAttempts += 1;
            if (aOlderAttempts === 1) return deferredA.promise;
            return okResponse({ items: [...msgsA.slice(0, 6)].reverse(), next_cursor: null });
          }
        }
        if (q.id === ROOM_B_ID) {
          return okResponse({ items: [...msgsB].reverse(), next_cursor: null });
        }
        return errResponse(400, "invalid", "Unexpected query");
      },
    });

    render(
      <AppProvider>
        <MessagesWorkspace />
      </AppProvider>,
    );

    await screen.findByText("FailRoomA msg 56");
    fireEvent.click(screen.getByTestId("room-history-load-older"));
    await waitFor(() => {
      expect(screen.getByTestId("room-history-load-older")).toBeDisabled();
    });

    // Switch to Room B while Room A's older load is in flight
    fireEvent.click(screen.getByRole("button", { name: /Beta Room/i }));
    await screen.findByText("HealthyRoomB msg 08");

    // Room A's older load fails while user is viewing Room B
    await act(async () => {
      deferredA.resolve(errResponse(500, "unavailable", "Alpha room page 2 failed."));
    });

    // Room B stays clean with zero error banner and zero Room A messages
    expect(screen.queryByTestId("room-history-older-error")).toBeNull();
    expect(screen.queryByText(/Alpha room page 2 failed/)).toBeNull();
    expect(screen.queryByText(/FailRoomA/)).toBeNull();
    expect(screen.getByTestId("room-history-exhausted")).toBeInTheDocument();

    // Switching back to Room A reveals Room A's isolated error and allows clean retry
    fireEvent.click(screen.getByRole("button", { name: /Alpha Room/i }));
    await screen.findByTestId("room-history-older-error");
    expect(screen.getByTestId("room-history-older-error")).toHaveTextContent(
      "Alpha room page 2 failed.",
    );

    fireEvent.click(screen.getByTestId("room-history-retry-older"));
    await screen.findByText("FailRoomA msg 01");
    expect(screen.queryByTestId("room-history-older-error")).toBeNull();
    const timeline = screen.getByTestId("room-messages-timeline");
    expect(getRenderedBubbleIds(timeline)).toEqual(msgsA.map((m) => String(m.id)));
  });

  it("anchors scroll position to the topmost visible message when layout bounding rects are available", async () => {
    const msgsA = makeRoomMessages(ROOM_A_ID, "Anchor room", 56);
    const page1Items = [...msgsA.slice(6)].reverse();
    const page2Items = [...msgsA.slice(0, 6)].reverse();

    installMockBackend({
      rooms: [
        {
          id: ROOM_A_ID,
          kind: "group",
          name: "Anchor Room",
          member_ids: [FOUNDER_ID, WORKER_ID],
          unread_count: 0,
          last_message_at: 1798000056,
        },
      ],
      onRoomMessagesQuery: (q) => {
        if (!q.cursor) {
          return okResponse({ items: page1Items, next_cursor: "cursor_anchor_p2" });
        }
        return okResponse({ items: page2Items, next_cursor: null });
      },
    });

    render(
      <AppProvider>
        <MessagesWorkspace />
      </AppProvider>,
    );

    const timeline = await screen.findByTestId("room-messages-timeline");
    await within(timeline).findByText("Anchor room msg 56");

    // Simulate real browser layout geometry: each bubble is 72px tall, timeline top is at y=100
    const rowHeight = 72;
    const containerTop = 100;
    const headerOffset = 40;
    timeline.scrollTop = 216; // Scrolled 3 rows down so the 4th rendered bubble (msg 10) is topmost visible

    vi.spyOn(timeline, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(0, containerTop, 600, 500),
    );
    const protoRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this === timeline) {
        return new DOMRect(0, containerTop, 600, 500);
      }
      if (this.hasAttribute("data-message-id")) {
        const siblings = Array.from(timeline.querySelectorAll<HTMLElement>("[data-message-id]"));
        const idx = siblings.indexOf(this);
        if (idx >= 0) {
          const top = containerTop + headerOffset + idx * rowHeight - timeline.scrollTop;
          return new DOMRect(0, top, 560, rowHeight);
        }
      }
      return protoRect.call(this);
    });

    const msg10Id = String(msgsA[9].id);
    const msg10BeforeTop = timeline
      .querySelector<HTMLElement>(`[data-message-id="${msg10Id}"]`)!
      .getBoundingClientRect().top;

    fireEvent.click(screen.getByTestId("room-history-load-older"));
    await within(timeline).findByText("Anchor room msg 01");

    // scrollTop shifted by exactly 6 prepended rows (6 * 72 = 432px) so msg 10 stayed at exact pixel top
    expect(timeline.scrollTop).toBe(216 + 6 * rowHeight);
    const msg10AfterTop = timeline
      .querySelector<HTMLElement>(`[data-message-id="${msg10Id}"]`)!
      .getBoundingClientRect().top;
    expect(msg10AfterTop).toBe(msg10BeforeTop);
  });
});
