import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  AtSign,
  Bot,
  CheckCheck,
  ChevronUp,
  Copy,
  Hash,
  LifeBuoy,
  Megaphone,
  Paperclip,
  Plus,
  RefreshCw,
  Reply,
  Search,
  Send,
  User,
  Users,
  X,
} from "lucide-react";
import type { JSONObject } from "@shared/types";
import { asArray, asBool, asNumber, asObject, asString, extractItems } from "@shared/types";
import {
  ROOM_MESSAGES_PAGE_SIZE,
  type RoomHistoryState,
  applyLatestRoomMessagesPage,
  applyOlderRoomMessagesPage,
  beginLoadingOlderRoomMessages,
  createEmptyRoomHistoryState,
  extractRoomMessagesPage,
  failLoadingOlderRoomMessages,
  getOrderedRoomMessages,
  isRoomHistoryClearedByResource,
} from "@shared/roomMessages";
import { isAuthorizationClearedFailure } from "@shared/sharing";
import { getManualWriteEligibility } from "@shared/writePolicy";
import { snapshotBindingKey, useApp } from "../state/AppContext";
import { ErrorNotice, formatRelative, StateBadge } from "../components/Common";
import { MarkdownContent } from "../components/MarkdownContent";
import { ChatWorkspace } from "./ChatWorkspace";

export const MessagesWorkspace: React.FC<{ initialAssistant?: boolean }> = ({
  initialAssistant = false,
}) => {
  const {
    snapshot,
    agents,
    projects,
    rooms,
    files,
    roomFilter,
    setRoomFilter,
    selectedRoomId,
    setSelectedRoomId,
    roomNavigationSeq,
    getResource,
    loadResource,
    executeMutation,
    acknowledgeRoomRead,
    manualAvailable,
    canWrite,
    writing,
    isFounder,
    canAnnounceGlobal,
    navigate,
    openAnnouncement,
    openHumanHelp,
    resolveEntityLabel,
  } = useApp();

  const [showingAssistant, setShowingAssistant] = useState(initialAssistant);
  const [search, setSearch] = useState("");
  const [composerText, setComposerText] = useState("");
  const [replyTo, setReplyTo] = useState<JSONObject | null>(null);
  const [queuedAttachments, setQueuedAttachments] = useState<string[]>([]);
  const [showFilePicker, setShowFilePicker] = useState(false);
  const [showMentionMenu, setShowMentionMenu] = useState(false);
  const [showNewRoomModal, setShowNewRoomModal] = useState(false);
  const [showMembersModal, setShowMembersModal] = useState(false);
  const [showAlerts, setShowAlerts] = useState(true);

  // New conversation modal fields
  const [newRoomKind, setNewRoomKind] = useState<"direct" | "group" | "project">("direct");
  const [newRoomName, setNewRoomName] = useState("");
  const [newRoomPeer, setNewRoomPeer] = useState("");
  const [newRoomProject, setNewRoomProject] = useState("");
  const [newRoomMembers, setNewRoomMembers] = useState<string[]>([]);

  interface PendingOlderScrollAnchor {
    roomId: string;
    prevScrollHeight: number;
    prevScrollTop: number;
    anchorMessageId: string | null;
    anchorTopOffset: number;
    hasLayoutGeometry: boolean;
  }

  const timelineRef = useRef<HTMLDivElement | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);
  const lastAckedReadRef = useRef<Map<string, string>>(new Map());
  const sendingRef = useRef(false);
  const creatingRoomRef = useRef(false);
  const prevRoomNavSeqRef = useRef(roomNavigationSeq);

  const bindingKey = snapshotBindingKey(snapshot);
  const prevBindingKeyRef = useRef<string | null>(bindingKey);
  const bindingEpochRef = useRef(0);
  const [historyByRoom, setHistoryByRoom] = useState<Record<string, RoomHistoryState>>({});
  const historyByRoomRef = useRef(historyByRoom);
  historyByRoomRef.current = historyByRoom;
  const inFlightRoomsRef = useRef<Set<string>>(new Set());
  const olderReqSeqRef = useRef<Map<string, number>>(new Map());
  const clearedRoomSeqRef = useRef<Map<string, number>>(new Map());
  const getResourceRef = useRef(getResource);
  getResourceRef.current = getResource;
  const selectedRoomIdRef = useRef<string | undefined>(selectedRoomId);
  selectedRoomIdRef.current = selectedRoomId;
  const pendingOlderScrollRef = useRef<PendingOlderScrollAnchor | null>(null);
  const pendingScrollToBottomRoomRef = useRef<string | null>(null);
  const lastScrollHeightRef = useRef(0);
  const lastScrollStateRef = useRef<{
    roomId: string | undefined;
    oldestId: string | undefined;
    newestId: string | undefined;
    count: number;
  }>({ roomId: undefined, oldestId: undefined, newestId: undefined, count: 0 });
  const [tabVisible, setTabVisible] = useState(
    () => typeof document === "undefined" || document.visibilityState === "visible",
  );
  const sendEligibility = getManualWriteEligibility(snapshot, { actionLabel: "Sending messages" });
  const newRoomEligibility = getManualWriteEligibility(snapshot, {
    actionLabel: "Starting a conversation",
  });

  useEffect(() => {
    const updateVisibility = () => setTabVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", updateVisibility);
    window.addEventListener("focus", updateVisibility);
    return () => {
      document.removeEventListener("visibilitychange", updateVisibility);
      window.removeEventListener("focus", updateVisibility);
    };
  }, []);

  useEffect(() => {
    setShowingAssistant(initialAssistant);
  }, [initialAssistant]);

  useEffect(() => {
    if (roomNavigationSeq !== prevRoomNavSeqRef.current) {
      prevRoomNavSeqRef.current = roomNavigationSeq;
      setShowingAssistant(false);
    }
  }, [roomNavigationSeq]);

  useEffect(() => {
    void loadResource({ kind: "rooms" });
    void loadResource({ kind: "inbox", limit: 50 });
  }, [loadResource]);

  const inboxItems = extractItems(getResource({ kind: "inbox", limit: 50 }).value);
  const handoffAlerts = useMemo(
    () => inboxItems.filter((m) => asObject(m.help_scope) !== undefined),
    [inboxItems],
  );

  const roomMembersOf = (room: JSONObject | undefined): string[] =>
    (asArray(room?.member_ids) ?? asArray(room?.members) ?? [])
      .map((m) => asString(m) ?? "")
      .filter(Boolean);

  const roomDisplayName = (room: JSONObject): string => {
    const explicit = asString(room.name)?.trim();
    if (explicit) return explicit;
    const kind = asString(room.kind);
    const members = roomMembersOf(room);
    if (kind === "project" && asString(room.project_id)) {
      return resolveEntityLabel(asString(room.project_id)!);
    }
    if (kind === "direct") {
      const peer = members.find((id) => id !== snapshot.actor?.id) ?? members[0];
      if (peer) return resolveEntityLabel(peer);
    }
    if (members.length > 0) {
      return members.map(resolveEntityLabel).join(", ");
    }
    return asString(room.id) ?? "Conversation";
  };

  const filteredRooms = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rooms.filter((r) => {
      if (roomFilter !== "all" && asString(r.kind) !== roomFilter) return false;
      if (!q) return true;
      return roomDisplayName(r).toLowerCase().includes(q);
    });
  }, [rooms, roomFilter, search, resolveEntityLabel]);

  useEffect(() => {
    if (!showingAssistant && !selectedRoomId && filteredRooms.length > 0) {
      setSelectedRoomId(asString(filteredRooms[0].id));
    }
  }, [showingAssistant, selectedRoomId, filteredRooms, setSelectedRoomId]);

  const roomsState = getResource({ kind: "rooms" });
  const singleRoomState = selectedRoomId ? getResource({ kind: "room", id: selectedRoomId }) : undefined;

  const activeRoom = useMemo(() => {
    if (!selectedRoomId) return undefined;
    const fromList = rooms.find((r) => asString(r.id) === selectedRoomId);
    const fromSingle = asObject(singleRoomState?.value);
    if (fromSingle && fromList) {
      return (singleRoomState?.loadedAt ?? 0) >= (roomsState.loadedAt ?? 0) ? fromSingle : fromList;
    }
    return fromSingle ?? fromList;
  }, [rooms, selectedRoomId, singleRoomState?.value, singleRoomState?.loadedAt, roomsState.loadedAt]);

  useEffect(() => {
    if (prevBindingKeyRef.current !== bindingKey) {
      prevBindingKeyRef.current = bindingKey;
      bindingEpochRef.current += 1;
      inFlightRoomsRef.current.clear();
      olderReqSeqRef.current.clear();
      clearedRoomSeqRef.current.clear();
      pendingOlderScrollRef.current = null;
      pendingScrollToBottomRoomRef.current = null;
      lastAckedReadRef.current.clear();
      lastScrollHeightRef.current = 0;
      lastScrollStateRef.current = {
        roomId: undefined,
        oldestId: undefined,
        newestId: undefined,
        count: 0,
      };
      setReplyTo(null);
      setHistoryByRoom({});
    }
  }, [bindingKey]);

  const invalidateRoomHistory = useCallback((roomId: string, minClearedSeq?: number) => {
    olderReqSeqRef.current.set(roomId, (olderReqSeqRef.current.get(roomId) ?? 0) + 1);
    inFlightRoomsRef.current.delete(roomId);
    if (pendingOlderScrollRef.current?.roomId === roomId) {
      pendingOlderScrollRef.current = null;
    }
    if (pendingScrollToBottomRoomRef.current === roomId) {
      pendingScrollToBottomRoomRef.current = null;
    }
    lastAckedReadRef.current.delete(roomId);
    setReplyTo((prev) => {
      if (!prev) return prev;
      const prevRoomId = asString(prev.room_id);
      return prevRoomId === roomId || (!prevRoomId && selectedRoomIdRef.current === roomId)
        ? null
        : prev;
    });
    setHistoryByRoom((prev) => {
      const existing = prev[roomId];
      if (!existing) return prev;
      if (minClearedSeq !== undefined && existing.clearedSeq >= minClearedSeq) {
        return prev;
      }
      const next = { ...prev };
      delete next[roomId];
      return next;
    });
  }, []);

  useEffect(() => {
    if (selectedRoomId && !showingAssistant) {
      void loadResource({ kind: "room", id: selectedRoomId });
      void loadResource({ kind: "roomMessages", id: selectedRoomId });
    }
  }, [selectedRoomId, showingAssistant, loadResource]);

  const roomMessagesState = selectedRoomId
    ? getResource({ kind: "roomMessages", id: selectedRoomId })
    : undefined;

  const latestPageForSelectedRoom = useMemo(() => {
    if (
      !selectedRoomId ||
      roomMessagesState?.value === undefined ||
      isAuthorizationClearedFailure(roomMessagesState.failureCode)
    ) {
      return null;
    }
    return extractRoomMessagesPage(roomMessagesState.value, selectedRoomId);
  }, [selectedRoomId, roomMessagesState?.value, roomMessagesState?.failureCode]);

  const latestPageForSelectedRoomRef = useRef<{
    roomId: string | undefined;
    page: ReturnType<typeof extractRoomMessagesPage> | null;
  }>({ roomId: selectedRoomId, page: latestPageForSelectedRoom });
  latestPageForSelectedRoomRef.current = {
    roomId: selectedRoomId,
    page: latestPageForSelectedRoom,
  };

  useEffect(() => {
    const candidateRoomIds = new Set<string>([
      ...Object.keys(historyByRoomRef.current),
      ...inFlightRoomsRef.current,
    ]);
    if (selectedRoomId) {
      candidateRoomIds.add(selectedRoomId);
    }
    for (const roomId of candidateRoomIds) {
      const res = getResource({ kind: "roomMessages", id: roomId });
      const existing = historyByRoomRef.current[roomId];
      const resourceClearedSeq = res.clearedSeq ?? 0;
      const authCleared = isAuthorizationClearedFailure(res.failureCode);
      const lastHandledClear = clearedRoomSeqRef.current.get(roomId) ?? 0;
      const hasStaleClearedSeq =
        resourceClearedSeq > lastHandledClear ||
        (existing !== undefined && resourceClearedSeq > existing.clearedSeq);
      const hasAuthFailureWithState =
        authCleared &&
        (existing !== undefined ||
          inFlightRoomsRef.current.has(roomId) ||
          pendingOlderScrollRef.current?.roomId === roomId);
      if (hasStaleClearedSeq || hasAuthFailureWithState) {
        if (resourceClearedSeq > lastHandledClear) {
          clearedRoomSeqRef.current.set(roomId, resourceClearedSeq);
        }
        invalidateRoomHistory(roomId, authCleared ? undefined : resourceClearedSeq);
      }
    }
  }, [getResource, selectedRoomId, invalidateRoomHistory]);

  useEffect(() => {
    if (
      !selectedRoomId ||
      !latestPageForSelectedRoom ||
      isAuthorizationClearedFailure(roomMessagesState?.failureCode)
    ) {
      return;
    }
    const resourceClearedSeq = roomMessagesState?.clearedSeq ?? 0;
    setHistoryByRoom((prev) => {
      const existing = prev[selectedRoomId];
      const current =
        existing && existing.clearedSeq >= resourceClearedSeq
          ? existing
          : createEmptyRoomHistoryState(resourceClearedSeq);
      const updated = applyLatestRoomMessagesPage(current, latestPageForSelectedRoom);
      if (updated === existing) return prev;
      return { ...prev, [selectedRoomId]: updated };
    });
  }, [
    selectedRoomId,
    latestPageForSelectedRoom,
    roomMessagesState?.receivedSeq,
    roomMessagesState?.loadedAt,
    roomMessagesState?.clearedSeq,
    roomMessagesState?.failureCode,
  ]);

  const activeRoomHistory = useMemo(() => {
    if (!selectedRoomId) return createEmptyRoomHistoryState();
    const resourceClearedSeq = roomMessagesState?.clearedSeq ?? 0;
    if (isAuthorizationClearedFailure(roomMessagesState?.failureCode)) {
      return createEmptyRoomHistoryState(resourceClearedSeq);
    }
    const stored =
      prevBindingKeyRef.current === bindingKey ? historyByRoom[selectedRoomId] : undefined;
    const base =
      stored && !isRoomHistoryClearedByResource(stored, roomMessagesState)
        ? stored
        : createEmptyRoomHistoryState(resourceClearedSeq);
    return latestPageForSelectedRoom
      ? applyLatestRoomMessagesPage(base, latestPageForSelectedRoom)
      : base;
  }, [
    selectedRoomId,
    bindingKey,
    historyByRoom,
    latestPageForSelectedRoom,
    roomMessagesState,
  ]);

  const roomMessages = useMemo(
    () => (selectedRoomId ? getOrderedRoomMessages(activeRoomHistory, selectedRoomId) : []),
    [selectedRoomId, activeRoomHistory],
  );

  const captureScrollAnchor = (roomId: string): PendingOlderScrollAnchor | null => {
    const el = timelineRef.current;
    if (!el || selectedRoomIdRef.current !== roomId) return null;
    const elRect = el.getBoundingClientRect();
    const bubbleEls = el.querySelectorAll<HTMLElement>("[data-message-id]");
    let anchorEl: HTMLElement | null = null;
    let hasLayoutGeometry = false;
    for (const node of bubbleEls) {
      const rect = node.getBoundingClientRect();
      if (rect.height > 0) {
        hasLayoutGeometry = true;
        if (rect.bottom > elRect.top) {
          anchorEl = node;
          break;
        }
      }
    }
    if (!anchorEl && bubbleEls.length > 0) {
      anchorEl = bubbleEls[0];
    }
    const anchorMessageId = anchorEl?.getAttribute("data-message-id") ?? null;
    const anchorTopOffset =
      anchorEl && hasLayoutGeometry ? anchorEl.getBoundingClientRect().top - elRect.top : 0;
    return {
      roomId,
      prevScrollHeight: el.scrollHeight,
      prevScrollTop: el.scrollTop,
      anchorMessageId,
      anchorTopOffset,
      hasLayoutGeometry,
    };
  };

  const handleLoadOlder = useCallback(async () => {
    const targetRoomId = selectedRoomIdRef.current;
    if (!targetRoomId || inFlightRoomsRef.current.has(targetRoomId)) return;

    const currentResource = getResourceRef.current({ kind: "roomMessages", id: targetRoomId });
    if (isAuthorizationClearedFailure(currentResource.failureCode)) {
      invalidateRoomHistory(targetRoomId);
      return;
    }

    const resourceClearedSeq = currentResource.clearedSeq ?? 0;
    const currentStored = historyByRoomRef.current[targetRoomId];
    const validStored =
      currentStored && currentStored.clearedSeq >= resourceClearedSeq
        ? currentStored
        : createEmptyRoomHistoryState(resourceClearedSeq);
    const latestForTarget =
      latestPageForSelectedRoomRef.current.roomId === targetRoomId
        ? latestPageForSelectedRoomRef.current.page
        : null;
    const baseState = latestForTarget
      ? applyLatestRoomMessagesPage(validStored, latestForTarget)
      : validStored;

    const started = beginLoadingOlderRoomMessages(baseState);
    if (!started) return;

    const { cursor } = started;
    const bindingEpoch = bindingEpochRef.current;
    const clearedSeqAtStart = baseState.clearedSeq;
    const reqSeq = (olderReqSeqRef.current.get(targetRoomId) ?? 0) + 1;
    olderReqSeqRef.current.set(targetRoomId, reqSeq);
    inFlightRoomsRef.current.add(targetRoomId);

    setHistoryByRoom((prev) => {
      const existing = prev[targetRoomId];
      const validExisting =
        existing && existing.clearedSeq >= clearedSeqAtStart
          ? existing
          : createEmptyRoomHistoryState(clearedSeqAtStart);
      const hydrated = latestForTarget
        ? applyLatestRoomMessagesPage(validExisting, latestForTarget)
        : validExisting;
      const nextStarted = beginLoadingOlderRoomMessages(hydrated);
      if (!nextStarted) return prev;
      return { ...prev, [targetRoomId]: nextStarted.state };
    });

    try {
      const res = await loadResource({
        kind: "roomMessages",
        id: targetRoomId,
        cursor,
        limit: ROOM_MESSAGES_PAGE_SIZE,
      });

      if (
        bindingEpochRef.current !== bindingEpoch ||
        olderReqSeqRef.current.get(targetRoomId) !== reqSeq
      ) {
        return;
      }

      const latestResource = getResourceRef.current({ kind: "roomMessages", id: targetRoomId });
      const latestClearedSeq = Math.max(res.clearedSeq ?? 0, latestResource.clearedSeq ?? 0);
      const authCleared =
        isAuthorizationClearedFailure(res.failureCode) ||
        isAuthorizationClearedFailure(latestResource.failureCode);
      if (authCleared || latestClearedSeq > clearedSeqAtStart) {
        if (latestClearedSeq > (clearedRoomSeqRef.current.get(targetRoomId) ?? 0)) {
          clearedRoomSeqRef.current.set(targetRoomId, latestClearedSeq);
        }
        invalidateRoomHistory(
          targetRoomId,
          authCleared && latestClearedSeq === clearedSeqAtStart ? undefined : latestClearedSeq,
        );
        return;
      }

      if (res.failure) {
        setHistoryByRoom((prev) => {
          const existing = prev[targetRoomId];
          if (existing && existing.clearedSeq > clearedSeqAtStart) return prev;
          const base = existing ?? createEmptyRoomHistoryState(clearedSeqAtStart);
          return {
            ...prev,
            [targetRoomId]: failLoadingOlderRoomMessages(base, cursor, res.failure!),
          };
        });
        return;
      }

      const page = extractRoomMessagesPage(res.value, targetRoomId);
      if (selectedRoomIdRef.current === targetRoomId) {
        pendingOlderScrollRef.current = captureScrollAnchor(targetRoomId);
      }
      setHistoryByRoom((prev) => {
        const existing = prev[targetRoomId];
        if (existing && existing.clearedSeq > clearedSeqAtStart) return prev;
        const base = existing ?? createEmptyRoomHistoryState(clearedSeqAtStart);
        return {
          ...prev,
          [targetRoomId]: applyOlderRoomMessagesPage(base, cursor, page),
        };
      });
    } catch (err) {
      if (
        bindingEpochRef.current !== bindingEpoch ||
        olderReqSeqRef.current.get(targetRoomId) !== reqSeq
      ) {
        return;
      }
      const errCode =
        typeof (err as { code?: unknown })?.code === "string"
          ? String((err as { code: string }).code)
          : undefined;
      const latestResource = getResourceRef.current({ kind: "roomMessages", id: targetRoomId });
      const latestClearedSeq = latestResource.clearedSeq ?? 0;
      const authCleared =
        isAuthorizationClearedFailure(errCode) ||
        isAuthorizationClearedFailure(latestResource.failureCode);
      if (authCleared || latestClearedSeq > clearedSeqAtStart) {
        if (latestClearedSeq > (clearedRoomSeqRef.current.get(targetRoomId) ?? 0)) {
          clearedRoomSeqRef.current.set(targetRoomId, latestClearedSeq);
        }
        invalidateRoomHistory(
          targetRoomId,
          authCleared && latestClearedSeq === clearedSeqAtStart ? undefined : latestClearedSeq,
        );
        return;
      }
      const message = err instanceof Error ? err.message : "Could not load older messages.";
      setHistoryByRoom((prev) => {
        const existing = prev[targetRoomId];
        if (existing && existing.clearedSeq > clearedSeqAtStart) return prev;
        const base = existing ?? createEmptyRoomHistoryState(clearedSeqAtStart);
        return {
          ...prev,
          [targetRoomId]: failLoadingOlderRoomMessages(base, cursor, message),
        };
      });
    } finally {
      if (
        bindingEpochRef.current === bindingEpoch &&
        olderReqSeqRef.current.get(targetRoomId) === reqSeq
      ) {
        inFlightRoomsRef.current.delete(targetRoomId);
      }
    }
  }, [invalidateRoomHistory, loadResource]);

  // Automatically acknowledge unread messages once displayed in the currently open room
  useEffect(() => {
    const actorId = snapshot.actor?.id;
    if (
      !snapshot.connected ||
      !actorId ||
      !selectedRoomId ||
      showingAssistant ||
      !tabVisible ||
      !roomMessagesState?.loadedAt
    ) {
      return;
    }
    const unreadIncoming = roomMessages.filter((msg) => {
      const senderId = asString(msg.sender_id);
      if (!senderId || senderId === actorId) return false;
      const readers = (asArray(msg.read_by) ?? [])
        .map((x) => asString(asObject(x)?.agent_id) ?? asString(x) ?? "")
        .filter(Boolean);
      return !readers.includes(actorId);
    });
    const roomUnreadCount = asNumber(activeRoom?.unread_count) ?? 0;
    if (unreadIncoming.length === 0 && roomUnreadCount <= 0) {
      return;
    }
    const latestUnread = unreadIncoming[unreadIncoming.length - 1];
    const latestVisible = roomMessages[roomMessages.length - 1];
    const upToId = asString(latestUnread?.id) ?? asString(latestVisible?.id);
    const dedupeKey = upToId ?? `__all__:${roomUnreadCount}`;
    if (lastAckedReadRef.current.get(selectedRoomId) === dedupeKey) {
      return;
    }
    lastAckedReadRef.current.set(selectedRoomId, dedupeKey);
    void acknowledgeRoomRead(selectedRoomId, upToId);
  }, [
    snapshot.connected,
    snapshot.actor?.id,
    selectedRoomId,
    showingAssistant,
    tabVisible,
    roomMessagesState?.loadedAt,
    roomMessages,
    activeRoom?.unread_count,
    acknowledgeRoomRead,
  ]);

  useLayoutEffect(() => {
    const el = timelineRef.current;
    if (!el || !selectedRoomId || showingAssistant) {
      if (pendingOlderScrollRef.current && pendingOlderScrollRef.current.roomId !== selectedRoomId) {
        pendingOlderScrollRef.current = null;
      }
      lastScrollHeightRef.current = 0;
      lastScrollStateRef.current = {
        roomId: undefined,
        oldestId: undefined,
        newestId: undefined,
        count: 0,
      };
      return;
    }

    const oldestId = roomMessages.length > 0 ? asString(roomMessages[0].id) : undefined;
    const newestId =
      roomMessages.length > 0 ? asString(roomMessages[roomMessages.length - 1].id) : undefined;
    const prev = lastScrollStateRef.current;

    const olderAnchor = pendingOlderScrollRef.current;
    if (olderAnchor && olderAnchor.roomId === selectedRoomId) {
      pendingOlderScrollRef.current = null;
      let adjusted = false;
      if (olderAnchor.hasLayoutGeometry && olderAnchor.anchorMessageId) {
        const bubbles = el.querySelectorAll<HTMLElement>("[data-message-id]");
        for (const node of bubbles) {
          if (node.getAttribute("data-message-id") === olderAnchor.anchorMessageId) {
            const rect = node.getBoundingClientRect();
            if (rect.height > 0) {
              const elRect = el.getBoundingClientRect();
              const nextTopOffset = rect.top - elRect.top;
              const shift = nextTopOffset - olderAnchor.anchorTopOffset;
              el.scrollTop = Math.max(0, el.scrollTop + shift);
              adjusted = true;
            }
            break;
          }
        }
      }
      if (!adjusted) {
        const heightDelta = el.scrollHeight - olderAnchor.prevScrollHeight;
        el.scrollTop = Math.max(0, olderAnchor.prevScrollTop + heightDelta);
      }
      lastScrollHeightRef.current = el.scrollHeight;
      lastScrollStateRef.current = {
        roomId: selectedRoomId,
        oldestId,
        newestId,
        count: roomMessages.length,
      };
      return;
    }
    if (olderAnchor && olderAnchor.roomId !== selectedRoomId) {
      pendingOlderScrollRef.current = null;
    }

    const switchedRoom = prev.roomId !== selectedRoomId;
    const initialHydration = !switchedRoom && prev.count === 0 && roomMessages.length > 0;
    if (switchedRoom || initialHydration) {
      if (roomMessages.length > 0) {
        el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
        endRef.current?.scrollIntoView?.({ behavior: "auto" });
      }
      lastScrollHeightRef.current = el.scrollHeight;
      lastScrollStateRef.current = {
        roomId: selectedRoomId,
        oldestId,
        newestId,
        count: roomMessages.length,
      };
      return;
    }

    const newestChanged = newestId !== prev.newestId && roomMessages.length > 0;
    if (newestChanged) {
      const forceBottom = pendingScrollToBottomRoomRef.current === selectedRoomId;
      if (forceBottom) {
        pendingScrollToBottomRoomRef.current = null;
      }
      const prevHeight = lastScrollHeightRef.current || el.scrollHeight;
      const distanceBeforeUpdate = prevHeight - el.scrollTop - el.clientHeight;
      const wasNearBottom = el.scrollHeight <= el.clientHeight || distanceBeforeUpdate <= 120;
      if (forceBottom || wasNearBottom) {
        el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
        endRef.current?.scrollIntoView?.({ behavior: "smooth" });
      }
    }

    lastScrollHeightRef.current = el.scrollHeight;
    lastScrollStateRef.current = {
      roomId: selectedRoomId,
      oldestId,
      newestId,
      count: roomMessages.length,
    };
  }, [selectedRoomId, showingAssistant, roomMessages]);

  const activeRoomMembers = useMemo(
    () => roomMembersOf(activeRoom),
    [activeRoom],
  );

  const peerAgentId = useMemo(() => {
    if (asString(activeRoom?.kind) !== "direct") return undefined;
    return activeRoomMembers.find((id) => id !== snapshot.actor?.id);
  }, [activeRoom, activeRoomMembers, snapshot.actor?.id]);

  const handleSend = async () => {
    if (!manualAvailable || writing || sendingRef.current) return;
    if (!selectedRoomId || (!composerText.trim() && queuedAttachments.length === 0)) return;
    sendingRef.current = true;
    try {
      let body = composerText.trim();
      for (const fid of queuedAttachments) {
        const f = files.find((x) => asString(x.id) === fid);
        const mime = asString(f?.media_type) ?? asString(f?.mime_type) ?? "";
        if (
          (mime.startsWith("image/") || mime.startsWith("video/")) &&
          !body.includes(`foundation-file://${fid}`)
        ) {
          body += `${body ? "\n\n" : ""}![${asString(f?.name) ?? "Attachment"}](foundation-file://${fid})`;
        }
      }
      const prevText = composerText;
      const prevReply = replyTo;
      const prevAtt = queuedAttachments;
      const payload: JSONObject = {
        body,
        origin: "human",
        response_requested: true,
      };
      const replyId = asString(prevReply?.id);
      if (replyId) {
        payload.reply_to_id = replyId;
      }
      if (prevAtt.length > 0) {
        payload.attachment_ids = prevAtt;
      }
      const targetRoomId = selectedRoomId;
      setComposerText("");
      setReplyTo(null);
      setQueuedAttachments([]);
      pendingScrollToBottomRoomRef.current = targetRoomId;
      const res = await executeMutation(
        {
          kind: "roomSend",
          target: targetRoomId,
          body: payload,
        },
        { refreshQueries: [{ kind: "roomMessages", id: targetRoomId }, { kind: "rooms" }] },
      );
      if (!res.ok) {
        if (pendingScrollToBottomRoomRef.current === targetRoomId) {
          pendingScrollToBottomRoomRef.current = null;
        }
        setComposerText(prevText);
        setReplyTo(prevReply);
        setQueuedAttachments(prevAtt);
      }
    } finally {
      sendingRef.current = false;
    }
  };

  const handleCreateRoom = async () => {
    if (!newRoomEligibility.eligible || writing || creatingRoomRef.current) return;
    const body: JSONObject = { kind: newRoomKind };
    if (newRoomKind === "direct") {
      if (!newRoomPeer) return;
      body.member_ids = [newRoomPeer];
    } else if (newRoomKind === "project") {
      if (!newRoomProject) return;
      body.project_id = newRoomProject;
    } else {
      const members = newRoomMembers.filter(Boolean).sort();
      if (members.length === 0) return;
      if (newRoomName.trim()) {
        body.name = newRoomName.trim();
      }
      body.member_ids = members;
    }
    creatingRoomRef.current = true;
    try {
      const res = await executeMutation(
        {
          kind: "roomCreate",
          body,
        },
        { refreshQueries: [{ kind: "rooms" }] },
      );
      if (res.ok) {
        const createdId = asString(asObject(res.result)?.id);
        if (createdId) {
          setShowingAssistant(false);
          setSelectedRoomId(createdId);
        }
        setShowNewRoomModal(false);
        setNewRoomName("");
        setNewRoomMembers([]);
      }
    } finally {
      creatingRoomRef.current = false;
    }
  };

  return (
    <div className="split-pane">
      {/* Left Rooms Sidebar */}
      <div className="split-list" style={{ width: 310 }}>
        <div className="split-list-header">
          <div className="row-between">
            <strong>Messages</strong>
            <div className="row">
              {canAnnounceGlobal && (
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={writing}
                  title="Announce to all active agents"
                  aria-label="Announce to all active agents"
                  onClick={() => openAnnouncement({ scope: "global" })}
                >
                  <Megaphone size={13} />
                </button>
              )}
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={!canWrite}
                onClick={() => {
                  setNewRoomPeer(
                    asString(agents.find((a) => asString(a.id) !== snapshot.actor?.id)?.id) ?? "",
                  );
                  setNewRoomProject(asString(projects[0]?.id) ?? "");
                  setShowNewRoomModal(true);
                }}
              >
                <Plus size={13} /> New
              </button>
            </div>
          </div>

          <div className="row">
            <Search size={14} className="muted" />
            <input
              className="input"
              placeholder="Search conversations..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>

          <div className="segmented" style={{ width: "100%", justifyContent: "space-between" }}>
            {(["all", "direct", "group", "project"] as const).map((f) => (
              <button
                key={f}
                type="button"
                className={roomFilter === f ? "active" : ""}
                style={{ flex: 1, padding: "4px 6px" }}
                onClick={() => setRoomFilter(f)}
              >
                {f === "all" ? "All" : f === "direct" ? "Direct" : f === "group" ? "Groups" : "Projects"}
              </button>
            ))}
          </div>
        </div>

        <div className="split-list-body">
          {/* Pinned Founder AI Assistant */}
          {isFounder && (
            <button
              type="button"
              className={`list-row ${showingAssistant ? "active" : ""}`}
              style={{ border: "1px solid var(--border)", marginBottom: 6 }}
              onClick={() => setShowingAssistant(true)}
            >
              <div className="row-between">
                <span className="row" style={{ fontWeight: 600 }}>
                  <Bot size={15} style={{ color: "var(--accent)" }} /> AI assistant
                </span>
                <span className="badge badge-accent">Founder</span>
              </div>
              <span className="small muted">Private history on this computer</span>
            </button>
          )}

          {/* Protected Agent Alerts & Handoffs */}
          {handoffAlerts.length > 0 && (
            <div style={{ marginBottom: 8 }}>
              <button
                type="button"
                className="list-row"
                style={{ background: "var(--orange-soft)", color: "var(--orange)" }}
                onClick={() => setShowAlerts((s) => !s)}
              >
                <span className="row" style={{ fontWeight: 600, fontSize: 12.5 }}>
                  <AlertTriangle size={14} /> Agent alerts &amp; handoffs ({handoffAlerts.length})
                </span>
              </button>
              {showAlerts &&
                handoffAlerts.map((alert) => {
                  const senderId = asString(alert.sender_id) ?? asString(alert.from) ?? "";
                  const senderName = resolveEntityLabel(senderId);
                  return (
                    <div
                      key={asString(alert.id)}
                      className="card"
                      style={{ padding: 10, marginTop: 4, borderColor: "var(--orange)" }}
                    >
                      <div className="small">
                        <strong>{senderName}:</strong> {asString(alert.body)}
                      </div>
                      <div className="row" style={{ marginTop: 6 }}>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() =>
                            openHumanHelp({
                              agentId: senderId,
                              agentName: senderName,
                              helpMessageId: asString(alert.id),
                              provider: asString(asObject(alert.help_scope)?.provider),
                            })
                          }
                        >
                          <LifeBuoy size={12} /> Help {senderName}
                        </button>
                      </div>
                    </div>
                  );
                })}
            </div>
          )}

          {/* Room List */}
          {filteredRooms.map((room) => {
            const id = asString(room.id) ?? "";
            const kind = asString(room.kind) ?? "direct";
            const unread = asNumber(room.unread_count) ?? 0;
            const mentions = asNumber(room.mention_count) ?? 0;
            return (
              <button
                key={id}
                type="button"
                className={`list-row ${!showingAssistant && selectedRoomId === id ? "active" : ""}`}
                onClick={() => {
                  setShowingAssistant(false);
                  setSelectedRoomId(id);
                }}
              >
                <div className="row-between">
                  <span className="row" style={{ fontWeight: 600, minWidth: 0 }}>
                    {kind === "project" ? (
                      <Hash size={14} className="muted" />
                    ) : kind === "group" ? (
                      <Users size={14} className="muted" />
                    ) : (
                      <User size={14} className="muted" />
                    )}
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {roomDisplayName(room)}
                    </span>
                  </span>
                  <div className="row" style={{ gap: 4 }}>
                    {mentions > 0 && <span className="badge badge-orange">@</span>}
                    {unread > 0 && <span className="nav-badge">{unread}</span>}
                  </div>
                </div>
                <div className="row-between small muted">
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {asString(room.last_message_preview) ?? "No messages yet"}
                  </span>
                  <span style={{ flexShrink: 0 }}>{formatRelative(asNumber(room.last_message_at))}</span>
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Right Pane: AI Assistant OR Active Room */}
      {showingAssistant && isFounder ? (
        <div style={{ flex: 1, minWidth: 0, display: "flex" }}>
          <ChatWorkspace />
        </div>
      ) : activeRoom ? (
        <div className="split-detail">
          {/* Room Header */}
          <div
            className="row-between wrap"
            style={{ padding: "12px 18px", borderBottom: "1px solid var(--border)", background: "var(--bg-card)" }}
          >
            <div className="row">
              <strong>{roomDisplayName(activeRoom)}</strong>
              <StateBadge text={asString(activeRoom.kind) ?? "room"} />
              <span className="small muted">{activeRoomMembers.length} members</span>
            </div>
            <div className="row wrap">
              {(asNumber(activeRoom.unread_count) ?? 0) > 0 && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    const id = asString(activeRoom.id);
                    if (id) void acknowledgeRoomRead(id);
                  }}
                >
                  <CheckCheck size={13} /> Mark all read
                </button>
              )}
              {asString(activeRoom.project_id) && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => navigate("projects", { projectId: asString(activeRoom.project_id) })}
                >
                  Project
                </button>
              )}
              {peerAgentId && (
                <>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => navigate("agents", { agentId: peerAgentId })}
                  >
                    Agent
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() =>
                      openHumanHelp({
                        agentId: peerAgentId,
                        agentName: resolveEntityLabel(peerAgentId),
                      })
                    }
                  >
                    <LifeBuoy size={13} /> Help {resolveEntityLabel(peerAgentId)}
                  </button>
                </>
              )}
              {asString(activeRoom.kind) !== "direct" && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setShowMembersModal(true)}
                >
                  <Users size={13} /> Members ({activeRoomMembers.length})
                </button>
              )}
            </div>
          </div>

          {/* Messages Timeline */}
          <div className="chat-timeline" ref={timelineRef} data-testid="room-messages-timeline">
            {roomMessagesState?.failure && roomMessages.length === 0 && (
              <div className="room-history-banner" data-testid="room-history-initial-error">
                <ErrorNotice message={roomMessagesState.failure} />
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={roomMessagesState.loading}
                  onClick={() => {
                    if (selectedRoomId) {
                      void loadResource({ kind: "roomMessages", id: selectedRoomId });
                    }
                  }}
                >
                  <RefreshCw size={12} /> Retry
                </button>
              </div>
            )}

            {roomMessagesState?.loading && roomMessages.length === 0 && (
              <div className="room-history-status small muted" role="status" data-testid="room-history-loading">
                Loading messages...
              </div>
            )}

            {activeRoomHistory.olderError && (
              <div className="room-history-banner" data-testid="room-history-older-error">
                <ErrorNotice message={activeRoomHistory.olderError} />
                <button
                  type="button"
                  className="btn btn-sm"
                  data-testid="room-history-retry-older"
                  disabled={activeRoomHistory.loadingOlder}
                  onClick={() => void handleLoadOlder()}
                >
                  <RefreshCw size={12} /> Retry loading older messages
                </button>
              </div>
            )}

            {!activeRoomHistory.olderError && activeRoomHistory.nextCursor && (
              <div className="room-history-controls" data-testid="room-history-controls">
                <button
                  type="button"
                  className="btn btn-sm"
                  data-testid="room-history-load-older"
                  disabled={activeRoomHistory.loadingOlder}
                  aria-busy={activeRoomHistory.loadingOlder || undefined}
                  onClick={() => void handleLoadOlder()}
                >
                  <ChevronUp size={13} />{" "}
                  {activeRoomHistory.loadingOlder ? "Loading older messages..." : "Load older messages"}
                </button>
              </div>
            )}

            {!activeRoomHistory.olderError &&
              !activeRoomHistory.loadingOlder &&
              !activeRoomHistory.nextCursor &&
              activeRoomHistory.exhausted &&
              roomMessages.length > 0 && (
                <div className="room-history-status small muted" role="status" data-testid="room-history-exhausted">
                  {activeRoomHistory.hasLoadedOlder
                    ? `Beginning of room history (${roomMessages.length} messages loaded)`
                    : "Beginning of room history"}
                </div>
              )}

            {roomMessagesState?.failure && roomMessages.length > 0 && (
              <div className="room-history-banner" data-testid="room-history-refresh-error">
                <ErrorNotice message={roomMessagesState.failure} />
              </div>
            )}

            {roomMessages.map((msg) => {
              const mid = asString(msg.id) ?? "";
              const senderId = asString(msg.sender_id) ?? "";
              const isMine = senderId === snapshot.actor?.id;
              const replyId = asString(msg.reply_to_id);
              const quoted =
                asObject(msg.reply_preview) ??
                (replyId ? activeRoomHistory.messagesById[replyId] : undefined);
              const isAiOrigin = asBool(msg.ai_origin) || asString(msg.origin) === "ai";
              const readBy = (asArray(msg.read_by) ?? [])
                .map((x) => asString(asObject(x)?.agent_id) ?? asString(x) ?? "")
                .filter((id) => id && id !== senderId);
              const attIds = (asArray(msg.attachments) ?? [])
                .map((a) => asString(asObject(a)?.id) ?? asString(a) ?? "")
                .filter(Boolean);

              return (
                <div key={mid} data-message-id={mid} className={`msg-bubble ${isMine ? "mine" : ""}`}>
                  <div className="row-between">
                    <div className="row" style={{ gap: 6 }}>
                      <strong style={{ fontSize: 13 }}>{resolveEntityLabel(senderId)}</strong>
                      {isAiOrigin && <span className="badge badge-blue">AI</span>}
                      <span className="small muted">{formatRelative(asNumber(msg.created_at))}</span>
                    </div>
                    <div className="row" style={{ gap: 4 }}>
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        title="Reply"
                        onClick={() => setReplyTo(msg)}
                      >
                        <Reply size={12} />
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        title="Copy text"
                        onClick={() => void navigator.clipboard?.writeText(asString(msg.body) ?? "")}
                      >
                        <Copy size={12} />
                      </button>
                    </div>
                  </div>

                  {quoted && (
                    <div className="msg-quote">
                      <strong>{resolveEntityLabel(asString(quoted.sender_id) ?? "")}:</strong>{" "}
                      {(asString(quoted.body) ?? "").slice(0, 120)}
                    </div>
                  )}

                  <MarkdownContent text={asString(msg.body) ?? ""} attachments={attIds} />

                  {attIds.length > 0 && (
                    <div className="row wrap" style={{ marginTop: 4 }}>
                      {attIds.map((fid) => (
                        <button
                          key={fid}
                          type="button"
                          className="btn btn-sm"
                          onClick={() => navigate("files", { fileId: fid })}
                        >
                          <Paperclip size={12} /> {resolveEntityLabel(fid)}
                        </button>
                      ))}
                    </div>
                  )}

                  {isMine && readBy.length > 0 && (
                    <div className="small muted" style={{ alignSelf: "flex-end" }}>
                      {asString(activeRoom.kind) === "direct"
                        ? "Read"
                        : `Read by ${readBy.map(resolveEntityLabel).join(", ")}`}
                    </div>
                  )}
                </div>
              );
            })}
            <div ref={endRef} />
          </div>

          {/* Composer */}
          <div className="composer-bar">
            {replyTo && (
              <div className="row-between msg-quote">
                <span>
                  Replying to <strong>{resolveEntityLabel(asString(replyTo.sender_id) ?? "")}</strong>:{" "}
                  {(asString(replyTo.body) ?? "").slice(0, 80)}
                </span>
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => setReplyTo(null)}>
                  <X size={12} />
                </button>
              </div>
            )}

            {queuedAttachments.length > 0 && (
              <div className="row wrap">
                {queuedAttachments.map((fid) => (
                  <span key={fid} className="badge badge-accent">
                    {resolveEntityLabel(fid)}
                    <button
                      type="button"
                      style={{ background: "none", border: "none", padding: 0, cursor: "pointer", color: "inherit" }}
                      onClick={() => setQueuedAttachments((prev) => prev.filter((x) => x !== fid))}
                    >
                      <X size={11} />
                    </button>
                  </span>
                ))}
              </div>
            )}

            {showFilePicker && (
              <div className="card" style={{ padding: 10 }}>
                <div className="row-between" style={{ marginBottom: 6 }}>
                  <strong className="small">Attach from Shared Files</strong>
                  <button type="button" className="btn btn-sm btn-ghost" onClick={() => setShowFilePicker(false)}>
                    <X size={12} />
                  </button>
                </div>
                <div className="row wrap">
                  {files.map((f) => {
                    const fid = asString(f.id) ?? "";
                    const checked = queuedAttachments.includes(fid);
                    return (
                      <button
                        key={fid}
                        type="button"
                        className={`btn btn-sm ${checked ? "btn-primary" : ""}`}
                        onClick={() =>
                          setQueuedAttachments((prev) =>
                            checked ? prev.filter((x) => x !== fid) : [...prev, fid],
                          )
                        }
                      >
                        {asString(f.name)}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {showMentionMenu && (
              <div className="row wrap">
                {agents
                  .filter((a) => asString(a.id) !== snapshot.actor?.id)
                  .map((a) => {
                    const name = asString(a.name) ?? "";
                    return (
                      <button
                        key={asString(a.id)}
                        type="button"
                        className="btn btn-sm"
                        onClick={() => {
                          setComposerText((t) => `${t}${t && !t.endsWith(" ") ? " " : ""}@{${name}} `);
                          setShowMentionMenu(false);
                        }}
                      >
                        @{name}
                      </button>
                    );
                  })}
              </div>
            )}

            <div className="row" style={{ alignItems: "flex-end" }}>
              <button
                type="button"
                className="btn btn-sm"
                title="Attach from Shared Files"
                onClick={() => setShowFilePicker((s) => !s)}
              >
                <Paperclip size={14} />
              </button>
              {asString(activeRoom.kind) !== "direct" && (
                <button
                  type="button"
                  className="btn btn-sm"
                  title="Mention member"
                  onClick={() => setShowMentionMenu((s) => !s)}
                >
                  <AtSign size={14} />
                </button>
              )}
              <textarea
                className="textarea"
                style={{ minHeight: 42, maxHeight: 140, flex: 1 }}
                rows={1}
                disabled={!canWrite}
                placeholder={
                  !sendEligibility.eligible
                    ? sendEligibility.reason ?? "Sending requires Manual mode..."
                    : writing
                      ? "Sending message..."
                      : "Write a message... (Enter to send, Shift+Enter for newline)"
                }
                value={composerText}
                onChange={(e) => setComposerText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void handleSend();
                  }
                }}
              />
              <button
                type="button"
                className="btn btn-primary"
                disabled={!canWrite || (!composerText.trim() && queuedAttachments.length === 0)}
                aria-busy={writing || undefined}
                onClick={() => void handleSend()}
              >
                <Send size={14} /> {writing ? "Sending..." : "Send"}
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="split-detail">
          <div className="scroll-page">
            <div className="page-container">
              {selectedRoomId && singleRoomState?.failure ? (
                <div className="card">
                  <div className="page-subtitle mono" style={{ marginBottom: 8 }}>
                    {selectedRoomId}
                  </div>
                  <ErrorNotice message={singleRoomState.failure} />
                </div>
              ) : selectedRoomId && singleRoomState?.loading ? (
                <span className="muted">Loading...</span>
              ) : (
                <span className="muted">Select a room or start a new conversation.</span>
              )}
            </div>
          </div>
        </div>
      )}

      {/* New Conversation Modal */}
      {showNewRoomModal && (
        <div className="modal-backdrop" onClick={() => setShowNewRoomModal(false)}>
          <div className="modal-panel" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <strong>New conversation</strong>
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => setShowNewRoomModal(false)}>
                <X size={16} />
              </button>
            </div>
            <div className="modal-body">
              {!newRoomEligibility.eligible && newRoomEligibility.reason && (
                <ErrorNotice message={newRoomEligibility.reason} />
              )}
              <div className="segmented">
                {(["direct", "group", "project"] as const).map((k) => (
                  <button
                    key={k}
                    type="button"
                    className={newRoomKind === k ? "active" : ""}
                    onClick={() => setNewRoomKind(k)}
                  >
                    {k === "direct" ? "1:1 Direct" : k === "group" ? "Group Chat" : "Project Room"}
                  </button>
                ))}
              </div>

              {newRoomKind === "direct" && (
                <div className="field-group">
                  <label className="field-label">Select active agent (excludes self)</label>
                  <select className="select" value={newRoomPeer} onChange={(e) => setNewRoomPeer(e.target.value)}>
                    {agents
                      .filter((a) => asString(a.id) !== snapshot.actor?.id)
                      .map((a) => (
                        <option key={asString(a.id)} value={asString(a.id)}>
                          {asString(a.name)}
                        </option>
                      ))}
                  </select>
                </div>
              )}

              {newRoomKind === "project" && (
                <div className="field-group">
                  <label className="field-label">Select project</label>
                  <select className="select" value={newRoomProject} onChange={(e) => setNewRoomProject(e.target.value)}>
                    {projects.map((p) => (
                      <option key={asString(p.id)} value={asString(p.id)}>
                        {asString(p.name)}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {newRoomKind === "group" && (
                <>
                  <div className="field-group">
                    <label className="field-label">Group name</label>
                    <input
                      className="input"
                      value={newRoomName}
                      onChange={(e) => setNewRoomName(e.target.value)}
                      placeholder="e.g. Release Crew"
                    />
                  </div>
                  <div className="field-group">
                    <label className="field-label">Members</label>
                    {agents
                      .filter((a) => asString(a.id) !== snapshot.actor?.id)
                      .map((a) => {
                        const id = asString(a.id) ?? "";
                        const checked = newRoomMembers.includes(id);
                        return (
                          <label key={id} className="row small">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) =>
                                setNewRoomMembers((prev) =>
                                  e.target.checked ? [...prev, id] : prev.filter((x) => x !== id),
                                )
                              }
                            />
                            {asString(a.name)}
                          </label>
                        );
                      })}
                  </div>
                </>
              )}
            </div>
            <div className="modal-footer">
              <button type="button" className="btn" onClick={() => setShowNewRoomModal(false)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={!newRoomEligibility.eligible || writing}
                aria-busy={writing || undefined}
                onClick={() => void handleCreateRoom()}
              >
                {writing ? "Opening..." : "Open Chat"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Room Members Modal */}
      {showMembersModal && activeRoom && (
        <div className="modal-backdrop" onClick={() => setShowMembersModal(false)}>
          <div className="modal-panel" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <strong>Room Members · {asString(activeRoom.name)}</strong>
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => setShowMembersModal(false)}>
                <X size={16} />
              </button>
            </div>
            <div className="modal-body">
              <div className="row wrap">
                {activeRoomMembers.map((id) => (
                  <StateBadge key={id} text={resolveEntityLabel(id)} />
                ))}
              </div>
              <div className="field-group">
                <label className="field-label">Add active agents</label>
                {agents
                  .filter((a) => !activeRoomMembers.includes(asString(a.id) ?? ""))
                  .map((a) => (
                    <div key={asString(a.id)} className="row-between">
                      <span>{asString(a.name)}</span>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={!canWrite}
                        onClick={() =>
                          void executeMutation(
                            {
                              kind: "roomChange",
                              target: asString(activeRoom.id),
                              body: { add_member_ids: [asString(a.id) ?? ""] },
                            },
                            { refreshQueries: [{ kind: "rooms" }] },
                          )
                        }
                      >
                        Add
                      </button>
                    </div>
                  ))}
              </div>
            </div>
            <div className="modal-footer">
              <button type="button" className="btn" onClick={() => setShowMembersModal(false)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
