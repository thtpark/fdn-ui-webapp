import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AtSign,
  Bot,
  CheckCheck,
  Copy,
  Hash,
  LifeBuoy,
  Megaphone,
  Paperclip,
  Plus,
  Reply,
  Search,
  Send,
  User,
  Users,
  X,
} from "lucide-react";
import type { JSONObject } from "@shared/types";
import { asArray, asBool, asNumber, asObject, asString, extractItems } from "@shared/types";
import type { AlertGroupItem } from "@shared/alertGrouping";
import { groupAlertMessages } from "@shared/alertGrouping";
import { getManualWriteEligibility } from "@shared/writePolicy";
import { snapshotBindingKey, useApp } from "../state/AppContext";
import { AlertGroupList } from "../components/AlertGroupList";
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
    reconnectVersion,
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
  const [selectedAlertGroupId, setSelectedAlertGroupId] = useState<string | null>(null);
  const [expandedAlertGroupIds, setExpandedAlertGroupIds] = useState<Set<string>>(() => new Set());
  const [extraInboxPages, setExtraInboxPages] = useState<JSONObject[][]>([]);
  const [extraNextCursor, setExtraNextCursor] = useState<string | null | undefined>(undefined);
  const [loadingMoreAlerts, setLoadingMoreAlerts] = useState(false);
  const alertBindingKeyRef = useRef<string | null>(snapshotBindingKey(snapshot));
  const loadedExtraPageCountRef = useRef(0);
  const inboxRefreshSeqRef = useRef(0);
  const lastHandledPage1SeqRef = useRef<number | undefined>(undefined);
  const previousLegacyGroupsRef = useRef<AlertGroupItem[]>([]);

  // New conversation modal fields
  const [newRoomKind, setNewRoomKind] = useState<"direct" | "group" | "project">("direct");
  const [newRoomName, setNewRoomName] = useState("");
  const [newRoomPeer, setNewRoomPeer] = useState("");
  const [newRoomProject, setNewRoomProject] = useState("");
  const [newRoomMembers, setNewRoomMembers] = useState<string[]>([]);

  const endRef = useRef<HTMLDivElement | null>(null);
  const lastAckedReadRef = useRef<Map<string, string>>(new Map());
  const sendingRef = useRef(false);
  const creatingRoomRef = useRef(false);
  const prevRoomNavSeqRef = useRef(roomNavigationSeq);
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

  const walkExtraInboxPages = useCallback(
    async (
      startCursor: string | null,
      targetCount: number,
      refreshSeq: number,
      bindingAtStart: string | null,
    ) => {
      if (targetCount <= 0) {
        if (
          inboxRefreshSeqRef.current === refreshSeq &&
          alertBindingKeyRef.current === bindingAtStart
        ) {
          loadedExtraPageCountRef.current = 0;
          setExtraInboxPages([]);
          setExtraNextCursor(undefined);
        }
        return;
      }
      const pages: JSONObject[][] = [];
      let cursor: string | null = startCursor;
      for (let i = 0; i < targetCount && cursor; i += 1) {
        const res = await loadResource({ kind: "inbox", limit: 50, cursor });
        if (
          inboxRefreshSeqRef.current !== refreshSeq ||
          alertBindingKeyRef.current !== bindingAtStart
        ) {
          return;
        }
        if (res.failure) {
          return;
        }
        pages.push(extractItems(res.value));
        cursor = asString(asObject(res.value)?.next_cursor) ?? null;
      }
      if (
        inboxRefreshSeqRef.current !== refreshSeq ||
        alertBindingKeyRef.current !== bindingAtStart
      ) {
        return;
      }
      loadedExtraPageCountRef.current = pages.length;
      setExtraInboxPages(pages);
      setExtraNextCursor(pages.length > 0 ? cursor : undefined);
    },
    [loadResource],
  );

  useEffect(() => {
    void loadResource({ kind: "rooms" });
    const refreshSeq = ++inboxRefreshSeqRef.current;
    const bindingAtStart = alertBindingKeyRef.current;
    void (async () => {
      const page1Res = await loadResource({ kind: "inbox", limit: 50 });
      if (
        inboxRefreshSeqRef.current !== refreshSeq ||
        alertBindingKeyRef.current !== bindingAtStart ||
        page1Res.failure
      ) {
        return;
      }
      if (page1Res.receivedSeq !== undefined) {
        lastHandledPage1SeqRef.current = page1Res.receivedSeq;
      }
      const freshPage1Cursor = asString(asObject(page1Res.value)?.next_cursor) ?? null;
      const targetExtraPages = loadedExtraPageCountRef.current;
      if (targetExtraPages > 0) {
        await walkExtraInboxPages(freshPage1Cursor, targetExtraPages, refreshSeq, bindingAtStart);
      }
    })();
  }, [loadResource, reconnectVersion, walkExtraInboxPages]);

  const currentBindingKey = snapshotBindingKey(snapshot);
  useEffect(() => {
    if (alertBindingKeyRef.current !== currentBindingKey) {
      alertBindingKeyRef.current = currentBindingKey;
      inboxRefreshSeqRef.current += 1;
      loadedExtraPageCountRef.current = 0;
      lastHandledPage1SeqRef.current = undefined;
      previousLegacyGroupsRef.current = [];
      setExtraInboxPages([]);
      setExtraNextCursor(undefined);
      setSelectedAlertGroupId(null);
      setExpandedAlertGroupIds(new Set());
    }
  }, [currentBindingKey]);

  const inboxPage1State = getResource({ kind: "inbox", limit: 50 });
  const inboxPage1Items = useMemo(
    () => extractItems(inboxPage1State.value),
    [inboxPage1State.value],
  );
  const page1NextCursor = asString(asObject(inboxPage1State.value)?.next_cursor) ?? null;
  const activeAlertNextCursor =
    extraNextCursor !== undefined ? extraNextCursor : page1NextCursor;

  useEffect(() => {
    const seq = inboxPage1State.receivedSeq;
    if (seq === undefined || seq === lastHandledPage1SeqRef.current) {
      return;
    }
    lastHandledPage1SeqRef.current = seq;
    const targetExtraPages = loadedExtraPageCountRef.current;
    if (targetExtraPages <= 0) {
      return;
    }
    const refreshSeq = ++inboxRefreshSeqRef.current;
    const bindingAtStart = alertBindingKeyRef.current;
    void walkExtraInboxPages(page1NextCursor, targetExtraPages, refreshSeq, bindingAtStart);
  }, [inboxPage1State.receivedSeq, page1NextCursor, walkExtraInboxPages]);

  const preferredAlertGroupIds = useMemo(() => {
    const ids = new Set<string>(expandedAlertGroupIds);
    if (selectedAlertGroupId) ids.add(selectedAlertGroupId);
    return ids;
  }, [selectedAlertGroupId, expandedAlertGroupIds]);

  const alertSummary = useMemo(
    () =>
      groupAlertMessages([inboxPage1Items, ...extraInboxPages], {
        viewerId: snapshot.actor?.id,
        previousGroups:
          alertBindingKeyRef.current === currentBindingKey
            ? previousLegacyGroupsRef.current
            : undefined,
        preferredGroupIds: preferredAlertGroupIds,
      }),
    [
      inboxPage1Items,
      extraInboxPages,
      snapshot.actor?.id,
      currentBindingKey,
      preferredAlertGroupIds,
    ],
  );

  useEffect(() => {
    previousLegacyGroupsRef.current = alertSummary.groups.filter((g) => g.isLegacyUngrouped);
    const validIds = new Set(alertSummary.groups.map((g) => g.groupId));
    const remap = alertSummary.reconciledGroupIds;
    setSelectedAlertGroupId((prev) => {
      if (!prev) return prev;
      const mapped = remap[prev] ?? prev;
      return validIds.has(mapped) ? mapped : null;
    });
    setExpandedAlertGroupIds((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        const mapped = remap[id] ?? id;
        if (mapped !== id) changed = true;
        if (validIds.has(mapped)) {
          next.add(mapped);
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [alertSummary]);

  const handleSelectAndToggleAlertGroup = useCallback((groupId: string) => {
    // Passive viewing: selecting or expanding an alert group never marks read or mutates disposition.
    setSelectedAlertGroupId(groupId);
    setExpandedAlertGroupIds((prev) => {
      const next = new Set(prev);
      if (next.has(groupId)) {
        next.delete(groupId);
      } else {
        next.add(groupId);
      }
      return next;
    });
  }, []);

  const handleLoadMoreAlerts = useCallback(async () => {
    if (!activeAlertNextCursor || loadingMoreAlerts) return;
    const refreshSeq = ++inboxRefreshSeqRef.current;
    const bindingAtStart = alertBindingKeyRef.current;
    setLoadingMoreAlerts(true);
    try {
      const res = await loadResource({ kind: "inbox", limit: 50, cursor: activeAlertNextCursor });
      if (
        inboxRefreshSeqRef.current !== refreshSeq ||
        alertBindingKeyRef.current !== bindingAtStart ||
        res.failure
      ) {
        return;
      }
      const items = extractItems(res.value);
      const nextCursor = asString(asObject(res.value)?.next_cursor) ?? null;
      loadedExtraPageCountRef.current += 1;
      setExtraInboxPages((prev) => [...prev, items]);
      setExtraNextCursor(nextCursor);
    } finally {
      setLoadingMoreAlerts(false);
    }
  }, [activeAlertNextCursor, loadingMoreAlerts, loadResource]);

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
    if (selectedRoomId && !showingAssistant) {
      void loadResource({ kind: "room", id: selectedRoomId });
      void loadResource({ kind: "roomMessages", id: selectedRoomId });
    }
  }, [selectedRoomId, showingAssistant, loadResource]);

  const roomMessagesState = selectedRoomId
    ? getResource({ kind: "roomMessages", id: selectedRoomId })
    : undefined;

  const roomMessages = useMemo(() => {
    if (!selectedRoomId) return [];
    const items = extractItems(roomMessagesState?.value);
    return [...items].sort((a, b) => {
      const ta = asNumber(a.created_at) ?? 0;
      const tb = asNumber(b.created_at) ?? 0;
      if (ta !== tb) return ta - tb;
      const sa = asNumber(a.sequence) ?? 0;
      const sb = asNumber(b.sequence) ?? 0;
      if (sa !== sb) return sa - sb;
      return (asString(a.id) ?? "").localeCompare(asString(b.id) ?? "");
    });
  }, [selectedRoomId, roomMessagesState?.value]);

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

  useEffect(() => {
    endRef.current?.scrollIntoView?.({ behavior: "smooth" });
  }, [roomMessages.length, selectedRoomId]);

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
      setComposerText("");
      setReplyTo(null);
      setQueuedAttachments([]);
      const res = await executeMutation(
        {
          kind: "roomSend",
          target: selectedRoomId,
          body: payload,
        },
        { refreshQueries: [{ kind: "roomMessages", id: selectedRoomId }, { kind: "rooms" }] },
      );
      if (!res.ok) {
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

          {/* Grouped Agent Alerts & Protected Handoffs */}
          <AlertGroupList
            summary={alertSummary}
            showAlerts={showAlerts}
            onToggleSection={() => setShowAlerts((s) => !s)}
            selectedGroupId={selectedAlertGroupId}
            expandedGroupIds={expandedAlertGroupIds}
            onSelectAndToggleGroup={handleSelectAndToggleAlertGroup}
            resolveEntityLabel={resolveEntityLabel}
            onOpenHumanHelp={(action, agentName) =>
              openHumanHelp({
                agentId: action.agentId,
                agentName,
                helpMessageId: action.messageId,
                provider: action.provider,
              })
            }
            onInspectAgent={(agentId) => navigate("agents", { agentId })}
            onOpenTask={(taskId) => navigate("tasks", { taskId, taskTab: "list" })}
            onOpenProject={(projectId) => navigate("projects", { projectId })}
            hasMore={Boolean(activeAlertNextCursor)}
            loadingMore={loadingMoreAlerts}
            onLoadMore={() => void handleLoadMoreAlerts()}
          />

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
          <div className="chat-timeline">
            {roomMessages.map((msg) => {
              const mid = asString(msg.id) ?? "";
              const senderId = asString(msg.sender_id) ?? "";
              const isMine = senderId === snapshot.actor?.id;
              const replyId = asString(msg.reply_to_id);
              const quoted =
                asObject(msg.reply_preview) ??
                (replyId ? roomMessages.find((m) => asString(m.id) === replyId) : undefined);
              const isAiOrigin = asBool(msg.ai_origin) || asString(msg.origin) === "ai";
              const readBy = (asArray(msg.read_by) ?? [])
                .map((x) => asString(asObject(x)?.agent_id) ?? asString(x) ?? "")
                .filter((id) => id && id !== senderId);
              const attIds = (asArray(msg.attachments) ?? [])
                .map((a) => asString(asObject(a)?.id) ?? asString(a) ?? "")
                .filter(Boolean);

              return (
                <div key={mid} className={`msg-bubble ${isMine ? "mine" : ""}`}>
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
