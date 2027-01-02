import { describe, expect, it } from "vitest";
import {
  ROOM_MESSAGES_PAGE_SIZE,
  applyLatestRoomMessagesPage,
  applyOlderRoomMessagesPage,
  beginLoadingOlderRoomMessages,
  createEmptyRoomHistoryState,
  extractRoomMessagesPage,
  failLoadingOlderRoomMessages,
  getOrderedRoomMessages,
  isRoomHistoryClearedByResource,
} from "../shared/roomMessages";
import { PreviewCLIEngine } from "../shared/previewData";
import type { JSONObject } from "../shared/types";

const ROOM_A = "room_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const ROOM_B = "room_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function makeMessage(roomId: string, index: number, overrides: Partial<JSONObject> = {}): JSONObject {
  const padded = String(index).padStart(4, "0");
  return {
    id: `rmsg_${roomId.slice(5, 9)}_${padded}`,
    room_id: roomId,
    sender_id: "agent_11111111111111111111111111111111",
    body: `History msg ${String(index).padStart(2, "0")}`,
    created_at: 1798000000 + index,
    revision: 1,
    ...overrides,
  };
}

describe("roomMessages pagination state machine", () => {
  it("loads 56 messages across pages of 50 and 6 in chronological order without duplicates and stops at exhaustion", () => {
    const all = Array.from({ length: 56 }, (_, idx) => makeMessage(ROOM_A, idx + 1));
    // Server returns newest-first pages: page 1 = 56..7 (50), page 2 = 6..1 (6)
    const page1 = extractRoomMessagesPage(
      { items: [...all.slice(6)].reverse(), next_cursor: "cursor_page_2" },
      ROOM_A,
    );
    const page2 = extractRoomMessagesPage(
      { items: [...all.slice(0, 6)].reverse(), next_cursor: null },
      ROOM_A,
    );

    expect(page1.items).toHaveLength(ROOM_MESSAGES_PAGE_SIZE);
    expect(page2.items).toHaveLength(6);

    let state = createEmptyRoomHistoryState();
    state = applyLatestRoomMessagesPage(state, page1);
    expect(state.nextCursor).toBe("cursor_page_2");
    expect(state.exhausted).toBe(false);
    expect(getOrderedRoomMessages(state, ROOM_A).map((m) => m.body)).toEqual(
      all.slice(6).map((m) => m.body),
    );

    const started = beginLoadingOlderRoomMessages(state);
    expect(started?.cursor).toBe("cursor_page_2");
    state = started!.state;
    expect(state.loadingOlder).toBe(true);
    // Double-trigger while loading is blocked
    expect(beginLoadingOlderRoomMessages(state)).toBeNull();

    state = applyOlderRoomMessagesPage(state, "cursor_page_2", page2);
    expect(state.loadingOlder).toBe(false);
    expect(state.nextCursor).toBeNull();
    expect(state.exhausted).toBe(true);
    expect(state.hasLoadedOlder).toBe(true);

    const ordered = getOrderedRoomMessages(state, ROOM_A);
    expect(ordered).toHaveLength(56);
    expect(ordered[0].body).toBe("History msg 01");
    expect(ordered[55].body).toBe("History msg 56");
    expect(ordered.map((m) => m.body)).toEqual(all.map((m) => m.body));
    // Exhausted room refuses further older-page requests
    expect(beginLoadingOlderRoomMessages(state)).toBeNull();
  });

  it("preserves exact failed cursor and loaded messages across failure and retries cleanly", () => {
    const all = Array.from({ length: 56 }, (_, idx) => makeMessage(ROOM_A, idx + 1));
    let state = applyLatestRoomMessagesPage(
      createEmptyRoomHistoryState(),
      extractRoomMessagesPage({ items: [...all.slice(6)].reverse(), next_cursor: "cursor_p2" }, ROOM_A),
    );

    const firstAttempt = beginLoadingOlderRoomMessages(state)!;
    expect(firstAttempt.cursor).toBe("cursor_p2");
    state = failLoadingOlderRoomMessages(firstAttempt.state, firstAttempt.cursor, "Backend timeout");

    expect(state.loadingOlder).toBe(false);
    expect(state.olderError).toBe("Backend timeout");
    expect(state.retryCursor).toBe("cursor_p2");
    expect(state.exhausted).toBe(false);
    expect(getOrderedRoomMessages(state, ROOM_A)).toHaveLength(50);

    // An overlapping page 1 refresh while in error state merges new messages without dropping retryCursor
    const msg57 = makeMessage(ROOM_A, 57);
    state = applyLatestRoomMessagesPage(
      state,
      extractRoomMessagesPage(
        { items: [msg57, ...all.slice(7).reverse()], next_cursor: "cursor_p2_refreshed" },
        ROOM_A,
      ),
    );
    expect(state.retryCursor).toBe("cursor_p2");
    expect(state.olderError).toBe("Backend timeout");
    // Message 7 (pushed off page 1 by msg 57) is retained
    expect(getOrderedRoomMessages(state, ROOM_A)).toHaveLength(51);

    // Retry uses the exact failed cursor
    const retry = beginLoadingOlderRoomMessages(state)!;
    expect(retry.cursor).toBe("cursor_p2");
    expect(retry.state.olderError).toBeNull();
    state = applyOlderRoomMessagesPage(
      retry.state,
      retry.cursor,
      extractRoomMessagesPage({ items: [...all.slice(0, 6)].reverse() }, ROOM_A),
    );

    expect(state.exhausted).toBe(true);
    expect(state.nextCursor).toBeNull();
    expect(state.retryCursor).toBeNull();
    const ordered = getOrderedRoomMessages(state, ROOM_A);
    expect(ordered).toHaveLength(57);
    expect(ordered[0].body).toBe("History msg 01");
    expect(ordered[56].body).toBe("History msg 57");
  });

  it("handles overlapping page-1 refresh during and after older-page loads without losing messages or un-exhausting", () => {
    const all = Array.from({ length: 56 }, (_, idx) => makeMessage(ROOM_A, idx + 1));
    let state = applyLatestRoomMessagesPage(
      createEmptyRoomHistoryState(),
      extractRoomMessagesPage({ items: [...all.slice(6)].reverse(), next_cursor: "cursor_p2" }, ROOM_A),
    );

    // Start loading older page 2
    const started = beginLoadingOlderRoomMessages(state)!;
    state = started.state;

    // Overlapping page 1 refresh arrives with msg 57 and updated read_by on msg 56, shifting msg 7 off page 1
    const msg56Read = makeMessage(ROOM_A, 56, {
      revision: 2,
      read_by: ["agent_11111111111111111111111111111111"],
    });
    const msg57 = makeMessage(ROOM_A, 57);
    const refreshedPage1 = [msg57, msg56Read, ...all.slice(7, 55).reverse()];
    state = applyLatestRoomMessagesPage(
      state,
      extractRoomMessagesPage({ items: refreshedPage1, next_cursor: "cursor_from_refresh" }, ROOM_A),
    );

    expect(state.loadingOlder).toBe(true);
    expect(state.nextCursor).toBe("cursor_p2");
    expect(getOrderedRoomMessages(state, ROOM_A)).toHaveLength(51); // 7..57 preserved!

    // Older page 2 completes with overlap on msg 7 (testing deduplication + revision preservation)
    const msg7Stale = makeMessage(ROOM_A, 7, { body: "Stale overwrite attempt", revision: 0 });
    state = applyOlderRoomMessagesPage(
      state,
      "cursor_p2",
      extractRoomMessagesPage({ items: [msg7Stale, ...all.slice(0, 6).reverse()] }, ROOM_A),
    );

    expect(state.exhausted).toBe(true);
    expect(state.nextCursor).toBeNull();
    const afterP2 = getOrderedRoomMessages(state, ROOM_A);
    expect(afterP2).toHaveLength(57);
    expect(afterP2[0].body).toBe("History msg 01");
    expect(afterP2[6].body).toBe("History msg 07"); // Stale revision did not downgrade msg 7
    expect(afterP2[55].revision).toBe(2);
    expect(afterP2[56].body).toBe("History msg 57");

    // Another page 1 refresh arrives after exhaustion with msg 58 and a non-null next_cursor
    const msg58 = makeMessage(ROOM_A, 58);
    state = applyLatestRoomMessagesPage(
      state,
      extractRoomMessagesPage(
        { items: [msg58, msg57, msg56Read, ...all.slice(8, 55).reverse()], next_cursor: "cursor_p1_later" },
        ROOM_A,
      ),
    );
    expect(state.exhausted).toBe(true);
    expect(state.nextCursor).toBeNull();
    const afterP3 = getOrderedRoomMessages(state, ROOM_A);
    expect(afterP3).toHaveLength(58);
    expect(afterP3[0].body).toBe("History msg 01");
    expect(afterP3[57].body).toBe("History msg 58");
  });

  it("filters out foreign-room messages and stops on repeated or empty-page cursors", () => {
    const foreign = makeMessage(ROOM_B, 1);
    const local = makeMessage(ROOM_A, 1);
    const extracted = extractRoomMessagesPage({ items: [foreign, local], next_cursor: "c1" }, ROOM_A);
    expect(extracted.items).toHaveLength(1);
    expect(extracted.items[0].room_id).toBe(ROOM_A);

    let state = applyLatestRoomMessagesPage(createEmptyRoomHistoryState(), extracted);
    const s1 = beginLoadingOlderRoomMessages(state)!;
    // Server returns repeated cursor "c1": must stop at exhaustion rather than loop
    state = applyOlderRoomMessagesPage(
      s1.state,
      s1.cursor,
      extractRoomMessagesPage({ items: [makeMessage(ROOM_A, 0)], next_cursor: "c1" }, ROOM_A),
    );
    expect(state.exhausted).toBe(true);
    expect(state.nextCursor).toBeNull();

    // Empty page with a cursor must also stop at exhaustion
    let state2 = applyLatestRoomMessagesPage(
      createEmptyRoomHistoryState(),
      extractRoomMessagesPage({ items: [local], next_cursor: "c_empty" }, ROOM_A),
    );
    const s2 = beginLoadingOlderRoomMessages(state2)!;
    state2 = applyOlderRoomMessagesPage(
      s2.state,
      s2.cursor,
      extractRoomMessagesPage({ items: [], next_cursor: "c_still_nonempty" }, ROOM_A),
    );
    expect(state2.exhausted).toBe(true);
    expect(state2.nextCursor).toBeNull();
  });

  it("breaks same-timestamp ties deterministically matching server descending ID order", () => {
    const sameTime = 1798000500;
    const msgs = [
      makeMessage(ROOM_A, 1, { id: "rmsg_0001_a", created_at: sameTime }),
      makeMessage(ROOM_A, 2, { id: "rmsg_0002_B", created_at: sameTime }),
      makeMessage(ROOM_A, 3, { id: "rmsg_0003_a", created_at: sameTime }),
    ];
    const state = applyLatestRoomMessagesPage(
      createEmptyRoomHistoryState(),
      extractRoomMessagesPage({ items: [msgs[2], msgs[0], msgs[1]], next_cursor: null }, ROOM_A),
    );
    expect(getOrderedRoomMessages(state, ROOM_A).map((m) => m.id)).toEqual([
      "rmsg_0001_a",
      "rmsg_0002_B",
      "rmsg_0003_a",
    ]);
  });

  it("detects authorization-cleared resources and monotonic clearedSeq invalidations while preserving transient failures", () => {
    const stateAt0 = applyLatestRoomMessagesPage(
      createEmptyRoomHistoryState(0),
      extractRoomMessagesPage({ items: [makeMessage(ROOM_A, 1)], next_cursor: "c2" }, ROOM_A),
    );

    expect(
      isRoomHistoryClearedByResource(stateAt0, { failureCode: "permission-denied", clearedSeq: 1 }),
    ).toBe(true);
    expect(
      isRoomHistoryClearedByResource(stateAt0, { failureCode: "not-found", clearedSeq: 1 }),
    ).toBe(true);
    // Even if failureCode is cleared during a subsequent reload or recovery, a higher clearedSeq invalidates old cache
    expect(
      isRoomHistoryClearedByResource(stateAt0, { failureCode: undefined, clearedSeq: 1 }),
    ).toBe(true);

    // Transient failures without a clearedSeq bump preserve cached history
    expect(
      isRoomHistoryClearedByResource(stateAt0, { failureCode: "unavailable", clearedSeq: 0 }),
    ).toBe(false);
    expect(
      isRoomHistoryClearedByResource(stateAt0, { failureCode: "timeout", clearedSeq: undefined }),
    ).toBe(false);

    // Fresh history hydrated at the matching clearedSeq is valid again
    const recoveredAt1 = applyLatestRoomMessagesPage(
      createEmptyRoomHistoryState(1),
      extractRoomMessagesPage({ items: [makeMessage(ROOM_A, 2)], next_cursor: null }, ROOM_A),
    );
    expect(
      isRoomHistoryClearedByResource(recoveredAt1, { failureCode: undefined, clearedSeq: 1 }),
    ).toBe(false);
    expect(
      isRoomHistoryClearedByResource(recoveredAt1, { failureCode: undefined, clearedSeq: 2 }),
    ).toBe(true);
  });
});

describe("PreviewCLIEngine roomMessages pagination", () => {
  it("paginates 56 seeded room messages in pages of 50 and 6 with stable cursor ceiling", () => {
    const engine = new PreviewCLIEngine();
    const created = engine.mutate(
      {
        kind: "roomCreate",
        body: { kind: "group", name: "Pagination Room", member_ids: ["agent_22222222222222222222222222222222"] },
      },
      "op_room_create_pagination",
    );
    const roomId = String((created.data as JSONObject).id);

    for (let i = 1; i <= 56; i++) {
      engine.mutate(
        {
          kind: "roomSend",
          target: roomId,
          body: { body: `Preview msg ${String(i).padStart(2, "0")}`, origin: "human" },
        },
        `op_room_send_${i}`,
      );
    }

    const p1 = engine.query({ kind: "roomMessages", id: roomId }).data as {
      items: JSONObject[];
      next_cursor: string | null;
    };
    expect(p1.items).toHaveLength(50);
    expect(p1.next_cursor).toBeTruthy();

    // Send a 57th message after page 1: existing page 1 cursor must not shift page 2!
    engine.mutate(
      {
        kind: "roomSend",
        target: roomId,
        body: { body: "Preview msg 57", origin: "human" },
      },
      "op_room_send_57",
    );

    const p2 = engine.query({
      kind: "roomMessages",
      id: roomId,
      cursor: p1.next_cursor!,
      limit: 50,
    }).data as {
      items: JSONObject[];
      next_cursor: string | null;
    };
    expect(p2.items).toHaveLength(6);
    expect(p2.next_cursor).toBeNull();

    const combinedIds = new Set([...p1.items, ...p2.items].map((m) => String(m.id)));
    expect(combinedIds.size).toBe(56);

    // Reject foreign-room cursor
    expect(() =>
      engine.query({
        kind: "roomMessages",
        id: "room_other_111111111111111111111111",
        cursor: p1.next_cursor!,
      }),
    ).toThrow();
  });
});
