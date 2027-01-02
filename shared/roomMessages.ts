import type { JSONObject, JSONValue, ResourceState } from "./types.js";
import { asNumber, asObject, asString, extractItems } from "./types.js";
import { isAuthorizationClearedFailure } from "./sharing.js";

export const ROOM_MESSAGES_PAGE_SIZE = 50;

export interface RoomMessagesPage {
  items: JSONObject[];
  nextCursor: string | null;
}

export interface RoomHistoryState {
  messagesById: Record<string, JSONObject>;
  nextCursor: string | null;
  exhausted: boolean;
  hasLoadedOlder: boolean;
  loadingOlder: boolean;
  inFlightCursor: string | null;
  olderError: string | null;
  retryCursor: string | null;
  consumedCursors: string[];
  initialized: boolean;
  clearedSeq: number;
}

export function createEmptyRoomHistoryState(clearedSeq = 0): RoomHistoryState {
  return {
    messagesById: {},
    nextCursor: null,
    exhausted: false,
    hasLoadedOlder: false,
    loadingOlder: false,
    inFlightCursor: null,
    olderError: null,
    retryCursor: null,
    consumedCursors: [],
    initialized: false,
    clearedSeq,
  };
}

export function isRoomHistoryClearedByResource(
  state: RoomHistoryState | undefined,
  resource: Pick<ResourceState, "failureCode" | "clearedSeq"> | undefined,
): boolean {
  if (!resource) return false;
  if (isAuthorizationClearedFailure(resource.failureCode)) {
    return true;
  }
  const resourceClearedSeq = resource.clearedSeq ?? 0;
  return Boolean(state && resourceClearedSeq > state.clearedSeq);
}

export function extractRoomMessagesPage(
  value: JSONValue | undefined,
  roomId: string,
): RoomMessagesPage {
  const expectedRoomId = roomId.trim();
  const rawItems = extractItems(value);
  const items = rawItems.filter((item) => {
    const id = asString(item.id)?.trim();
    if (!id) return false;
    const itemRoomId = asString(item.room_id)?.trim();
    if (expectedRoomId && itemRoomId && itemRoomId !== expectedRoomId) {
      return false;
    }
    return true;
  });
  const obj = asObject(value);
  const rawCursor = asString(obj?.next_cursor)?.trim();
  return {
    items,
    nextCursor: rawCursor ? rawCursor : null,
  };
}

export function compareRoomMessages(a: JSONObject, b: JSONObject): number {
  const ta = asNumber(a.created_at) ?? 0;
  const tb = asNumber(b.created_at) ?? 0;
  if (ta !== tb) return ta - tb;
  const sa = asNumber(a.sequence) ?? 0;
  const sb = asNumber(b.sequence) ?? 0;
  if (sa !== sb) return sa - sb;
  const ida = asString(a.id) ?? "";
  const idb = asString(b.id) ?? "";
  if (ida < idb) return -1;
  if (ida > idb) return 1;
  return 0;
}

function mergeMessagesById(
  existing: Record<string, JSONObject>,
  incoming: JSONObject[],
  preferIncomingOnEqualRevision: boolean,
): Record<string, JSONObject> {
  if (incoming.length === 0) return existing;
  let next: Record<string, JSONObject> | null = null;
  for (const msg of incoming) {
    const id = asString(msg.id)?.trim();
    if (!id) continue;
    const currentMap = next ?? existing;
    const prev = currentMap[id];
    if (!prev) {
      if (!next) next = { ...existing };
      next[id] = msg;
      continue;
    }
    if (prev === msg) continue;
    const prevRev = asNumber(prev.revision);
    const incRev = asNumber(msg.revision);
    const shouldReplace =
      prevRev !== undefined && incRev !== undefined
        ? incRev > prevRev || (incRev === prevRev && preferIncomingOnEqualRevision)
        : preferIncomingOnEqualRevision;
    if (shouldReplace) {
      if (!next) next = { ...existing };
      next[id] = msg;
    }
  }
  return next ?? existing;
}

export function applyLatestRoomMessagesPage(
  state: RoomHistoryState,
  page: RoomMessagesPage,
): RoomHistoryState {
  const messagesById = mergeMessagesById(state.messagesById, page.items, true);

  if (!state.initialized) {
    return {
      ...state,
      messagesById,
      nextCursor: page.nextCursor,
      exhausted: page.nextCursor === null,
      initialized: true,
    };
  }

  // Once the user has paginated older pages, has an older-page load in flight,
  // or holds a failed cursor ready for retry, a latest-page refresh updates
  // messages in place without rewinding or clearing pagination progress.
  if (state.hasLoadedOlder || state.loadingOlder || state.retryCursor !== null) {
    if (messagesById === state.messagesById) {
      return state;
    }
    return {
      ...state,
      messagesById,
    };
  }

  const hadExistingMessages = Object.keys(state.messagesById).length > 0;
  const hasOverlap = page.items.some((item) => {
    const id = asString(item.id)?.trim();
    return Boolean(id && id in state.messagesById);
  });

  // If page 1 already reached the beginning of history and the refreshed top page
  // overlaps with retained messages, history remains contiguous and exhausted.
  let nextCursor = page.nextCursor;
  let exhausted = page.nextCursor === null;
  if (state.exhausted && hadExistingMessages && (page.items.length === 0 || hasOverlap)) {
    nextCursor = null;
    exhausted = true;
  }

  if (
    messagesById === state.messagesById &&
    nextCursor === state.nextCursor &&
    exhausted === state.exhausted
  ) {
    return state;
  }

  return {
    ...state,
    messagesById,
    nextCursor,
    exhausted,
  };
}

export function beginLoadingOlderRoomMessages(
  state: RoomHistoryState,
): { state: RoomHistoryState; cursor: string } | null {
  if (state.loadingOlder) return null;
  const cursor = state.retryCursor ?? state.nextCursor;
  if (!cursor) return null;
  return {
    cursor,
    state: {
      ...state,
      loadingOlder: true,
      inFlightCursor: cursor,
      olderError: null,
    },
  };
}

export function applyOlderRoomMessagesPage(
  state: RoomHistoryState,
  requestedCursor: string,
  page: RoomMessagesPage,
): RoomHistoryState {
  const messagesById = mergeMessagesById(state.messagesById, page.items, false);
  const consumedSet = new Set(state.consumedCursors);
  consumedSet.add(requestedCursor);

  const rawNext = page.nextCursor;
  const nextCursor =
    rawNext && rawNext !== requestedCursor && !consumedSet.has(rawNext) && page.items.length > 0
      ? rawNext
      : null;

  return {
    ...state,
    messagesById,
    nextCursor,
    exhausted: nextCursor === null,
    hasLoadedOlder: true,
    loadingOlder: false,
    inFlightCursor: null,
    olderError: null,
    retryCursor: null,
    consumedCursors: Array.from(consumedSet),
    initialized: true,
  };
}

export function failLoadingOlderRoomMessages(
  state: RoomHistoryState,
  requestedCursor: string,
  errorMessage: string,
): RoomHistoryState {
  const message = errorMessage.trim() || "Could not load older messages.";
  return {
    ...state,
    nextCursor: state.nextCursor ?? requestedCursor,
    exhausted: false,
    loadingOlder: false,
    inFlightCursor: null,
    olderError: message,
    retryCursor: requestedCursor,
  };
}

export function getOrderedRoomMessages(
  state: RoomHistoryState | undefined,
  roomId: string,
): JSONObject[] {
  if (!state) return [];
  const expectedRoomId = roomId.trim();
  return Object.values(state.messagesById)
    .filter((msg) => {
      const itemRoomId = asString(msg.room_id)?.trim();
      return !expectedRoomId || !itemRoomId || itemRoomId === expectedRoomId;
    })
    .sort(compareRoomMessages);
}
