import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  AtSign,
  Bot,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  Copy,
  Hash,
  Inbox,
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
  INBOX_QUERY,
  inboxAlertCategoryLabel,
  inboxAlertProvider,
  inboxMessageAttachmentIds,
  inboxMessageContent,
  inboxMessageId,
  inboxMessageIsUnread,
  inboxMessageKindLabel,
  inboxMessageRecipientId,
  inboxMessageSenderId,
  isProtectedInboxAlert,
  partitionInboxMessages,
} from "@shared/inbox";
import { useApp } from "../state/AppContext";
import { EntityTimestamp, ErrorNotice, formatRelative, StateBadge } from "../components/Common";
import { EntityLinkButton } from "../components/EntityLink";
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
    roomNavigation,
    getResource,
    loadResource,
    executeMutation,
    acknowledgeRoomRead,
    manualAvailable,
    isFounder,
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
  const [showInbox, setShowInbox] = useState(true);
  const [selectedInboxMessageId, setSelectedInboxMessageId] = useState<string | undefined>(undefined);
  const [loadedRoomNavSeq, setLoadedRoomNavSeq] = useState(0);

  // New conversation modal fields
  const [newRoomKind, setNewRoomKind] = useState<"direct" | "group" | "project">("direct");
  const [newRoomName, setNewRoomName] = useState("");
  const [newRoomPeer, setNewRoomPeer] = useState("");
  const [newRoomProject, setNewRoomProject] = useState("");
  const [newRoomMembers, setNewRoomMembers] = useState<string[]>([]);

  const endRef = useRef<HTMLDivElement | null>(null);
  const lastAckedReadRef = useRef<Map<string, string>>(new Map());
  const [tabVisible, setTabVisible] = useState(
    () => typeof document === "undefined" || document.visibilityState === "visible",
  );

  useEffect(() => {
    const updateVisibility = () => setTabVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", updateVisibility);
    window.addEventListener("focus", updateVisibility);
    return () => {
      document.removeEventListener("visibilitychange", updateVisibility);
      window.removeEventListener("focus", updateVisibility);
    };
  }, []);

  const accountKey = snapshot.connected
    ? `${snapshot.binding?.instance_id ?? ""}:${snapshot.binding?.agent_id ?? ""}:${snapshot.binding?.device_id ?? ""}:${snapshot.binding?.generation ?? 0}:${snapshot.actor?.id ?? ""}:${snapshot.preview ? "preview" : "live"}`
    : "";

  useEffect(() => {
    setShowingAssistant(initialAssistant);
    if (initialAssistant) {
      setSelectedInboxMessageId(undefined);
      setSelectedRoomId(undefined);
    }
  }, [initialAssistant, setSelectedRoomId]);

  useEffect(() => {
    if (roomNavigation?.roomId) {
      setShowingAssistant(false);
      setSelectedInboxMessageId(undefined);
    }
  }, [roomNavigation?.roomId, roomNavigation?.seq]);

  useEffect(() => {
    setSelectedInboxMessageId(undefined);
    setLoadedRoomNavSeq(0);
    setReplyTo(null);
    setQueuedAttachments([]);
    setComposerText("");
    lastAckedReadRef.current.clear();
    if (!snapshot.connected) return;
    void loadResource({ kind: "rooms" });
    void loadResource(INBOX_QUERY);
  }, [snapshot.connected, accountKey, loadResource]);

  const inboxState = getResource(INBOX_QUERY);
  const { alerts: handoffAlerts, ordinary: ordinaryMessages } = useMemo(
    () => partitionInboxMessages(inboxState.value, snapshot.actor?.id),
    [inboxState.value, snapshot.actor?.id],
  );

  const searchQuery = search.trim().toLowerCase();

  const matchesInboxSearch = (msg: JSONObject): boolean => {
    if (!searchQuery) return true;
    const senderId = inboxMessageSenderId(msg);
    const senderName = senderId ? resolveEntityLabel(senderId) : "";
    const content = inboxMessageContent(msg);
    const id = inboxMessageId(msg) ?? "";
    const kind = asString(msg.kind) ?? "";
    return (
      senderName.toLowerCase().includes(searchQuery) ||
      senderId.toLowerCase().includes(searchQuery) ||
      content.toLowerCase().includes(searchQuery) ||
      id.toLowerCase().includes(searchQuery) ||
      kind.toLowerCase().includes(searchQuery)
    );
  };

  const visibleAlerts = useMemo(
    () => handoffAlerts.filter(matchesInboxSearch),
    [handoffAlerts, searchQuery, resolveEntityLabel],
  );

  const visibleOrdinaryMessages = useMemo(
    () => ordinaryMessages.filter(matchesInboxSearch),
    [ordinaryMessages, searchQuery, resolveEntityLabel],
  );

  const selectedInboxMessage = useMemo(() => {
    if (!selectedInboxMessageId) return undefined;
    return (
      ordinaryMessages.find((m) => inboxMessageId(m) === selectedInboxMessageId) ??
      handoffAlerts.find((m) => inboxMessageId(m) === selectedInboxMessageId)
    );
  }, [selectedInboxMessageId, ordinaryMessages, handoffAlerts]);

  useEffect(() => {
    if (
      selectedInboxMessageId &&
      !inboxState.loading &&
      inboxState.value !== undefined &&
      !selectedInboxMessage
    ) {
      setSelectedInboxMessageId(undefined);
    }
  }, [selectedInboxMessageId, inboxState.loading, inboxState.value, selectedInboxMessage]);

  const handleRefreshInbox = () => {
    if (!snapshot.connected) return;
    void loadResource(INBOX_QUERY);
    void loadResource({ kind: "rooms" });
  };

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

  const isIntentionallyOpenedRoom =
    Boolean(selectedRoomId) &&
    roomNavigation?.roomId === selectedRoomId &&
    !showingAssistant &&
    !selectedInboxMessageId;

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
    if (!snapshot.connected || !isIntentionallyOpenedRoom || !selectedRoomId || !roomNavigation) {
      return;
    }
    const navSeq = roomNavigation.seq;
    let cancelled = false;
    void loadResource({ kind: "room", id: selectedRoomId });
    void loadResource({ kind: "roomMessages", id: selectedRoomId }).then((state) => {
      if (!cancelled && !state.failure && state.loadedAt) {
        setLoadedRoomNavSeq(navSeq);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [
    snapshot.connected,
    isIntentionallyOpenedRoom,
    selectedRoomId,
    roomNavigation?.roomId,
    roomNavigation?.seq,
    loadResource,
  ]);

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

  // Only acknowledge unread messages after intentional room navigation and a fresh message load
  useEffect(() => {
    const actorId = snapshot.actor?.id;
    if (
      !snapshot.connected ||
      !actorId ||
      !selectedRoomId ||
      !isIntentionallyOpenedRoom ||
      !roomNavigation ||
      loadedRoomNavSeq !== roomNavigation.seq ||
      !tabVisible ||
      roomMessagesState?.loading ||
      roomMessagesState?.failure ||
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
    isIntentionallyOpenedRoom,
    roomNavigation,
    loadedRoomNavSeq,
    tabVisible,
    roomMessagesState?.loading,
    roomMessagesState?.failure,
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
    if (!selectedRoomId || (!composerText.trim() && queuedAttachments.length === 0)) return;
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
  };

  const handleCreateRoom = async () => {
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
        setSelectedInboxMessageId(undefined);
        setSelectedRoomId(createdId);
      }
      setShowNewRoomModal(false);
      setNewRoomName("");
      setNewRoomMembers([]);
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
              <button
                type="button"
                className="btn btn-sm"
                title="Refresh inbox and rooms"
                aria-label="Refresh inbox"
                disabled={!snapshot.connected || inboxState.loading}
                onClick={handleRefreshInbox}
              >
                <RefreshCw size={13} />
              </button>
              {isFounder && (
                <button
                  type="button"
                  className="btn btn-sm"
                  title="Announce to all active agents"
                  onClick={() => openAnnouncement({ scope: "global" })}
                >
                  <Megaphone size={13} />
                </button>
              )}
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={!manualAvailable}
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
              placeholder="Search inbox and rooms..."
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
              onClick={() => {
                setSelectedRoomId(undefined);
                setSelectedInboxMessageId(undefined);
                setShowingAssistant(true);
              }}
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

          {/* Inbox Load Failure / Initial Loading */}
          {inboxState.failure && (
            <div data-testid="inbox-error" style={{ marginBottom: 8 }}>
              <ErrorNotice message={`Could not load inbox: ${inboxState.failure}`} />
              <div className="row-between small muted" style={{ marginTop: 4, padding: "0 2px" }}>
                <span>
                  {inboxState.value !== undefined
                    ? "Showing last loaded inbox items."
                    : "Inbox unavailable."}
                </span>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={!snapshot.connected || inboxState.loading}
                  onClick={() => void loadResource(INBOX_QUERY)}
                >
                  Retry
                </button>
              </div>
            </div>
          )}

          {inboxState.loading && inboxState.value === undefined && !inboxState.failure && (
            <div className="small muted" data-testid="inbox-loading" style={{ padding: "4px 8px 8px" }}>
              Loading inbox...
            </div>
          )}

          {/* Protected Alerts & Handoffs */}
          <section aria-label="Protected alerts & handoffs" data-testid="inbox-alerts-section" style={{ marginBottom: 8 }}>
            <button
              type="button"
              className="list-row"
              aria-expanded={showAlerts}
              style={
                visibleAlerts.length > 0
                  ? { background: "var(--orange-soft)", color: "var(--orange)" }
                  : { background: "var(--bg-hover)", color: "var(--text-secondary)" }
              }
              onClick={() => setShowAlerts((s) => !s)}
            >
              <div className="row-between">
                <span className="row" style={{ fontWeight: 600, fontSize: 12.5 }}>
                  {showAlerts ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  <AlertTriangle size={14} /> Protected alerts &amp; handoffs ({visibleAlerts.length})
                </span>
              </div>
            </button>
            {showAlerts && (
              visibleAlerts.length === 0 ? (
                !(inboxState.loading && inboxState.value === undefined) &&
                !(inboxState.failure && inboxState.value === undefined) && (
                  <div className="small muted" style={{ padding: "4px 10px 6px" }}>
                    {searchQuery ? "No protected alerts match your search." : "No protected handoff alerts."}
                  </div>
                )
              ) : (
                <div style={{ maxHeight: 260, overflowY: "auto", display: "flex", flexDirection: "column", gap: 6, marginTop: 4 }}>
                  {visibleAlerts.map((alert, index) => {
                    const alertId = inboxMessageId(alert) ?? `alert_${index}`;
                    const senderId = inboxMessageSenderId(alert);
                    const senderName = senderId ? resolveEntityLabel(senderId) : "Unknown sender";
                    const provider = inboxAlertProvider(alert);
                    const categoryLabel = inboxAlertCategoryLabel(alert);
                    const content = inboxMessageContent(alert);
                    const isSelected = !showingAssistant && selectedInboxMessageId === alertId;
                    return (
                      <div
                        key={alertId}
                        data-testid={`inbox-alert-${alertId}`}
                        className="card"
                        style={{
                          padding: 10,
                          borderColor: isSelected ? "var(--accent)" : "var(--orange)",
                          background: isSelected ? "var(--accent-subtle)" : undefined,
                        }}
                      >
                        <div className="row-between" style={{ gap: 6 }}>
                          <strong className="small">{senderName}</strong>
                          <span className="small muted" style={{ flexShrink: 0 }}>
                            {formatRelative(asNumber(alert.created_at))}
                          </span>
                        </div>
                        <div className="row wrap" style={{ gap: 4, marginTop: 4 }}>
                          <span className="badge badge-orange">{categoryLabel}</span>
                          {provider && <span className="badge badge-neutral">{provider}</span>}
                          {asBool(alert.urgent) && <span className="badge badge-red">Urgent</span>}
                        </div>
                        <div
                          className="small"
                          style={{
                            marginTop: 6,
                            wordBreak: "break-word",
                            whiteSpace: "pre-wrap",
                          }}
                        >
                          {content}
                        </div>
                        <div className="row wrap" style={{ marginTop: 8 }}>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => {
                              setShowingAssistant(false);
                              setSelectedRoomId(undefined);
                              setSelectedInboxMessageId(alertId);
                            }}
                          >
                            View alert
                          </button>
                          {senderId && (
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={() =>
                                openHumanHelp({
                                  agentId: senderId,
                                  agentName: senderName,
                                  helpMessageId: inboxMessageId(alert),
                                  provider,
                                })
                              }
                            >
                              <LifeBuoy size={12} /> Help {senderName}
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )
            )}
          </section>

          {/* Ordinary Inbox Messages */}
          <section aria-label="Inbox messages" data-testid="inbox-messages-section" style={{ marginBottom: 8 }}>
            <button
              type="button"
              className="list-row"
              aria-expanded={showInbox}
              style={{ background: "var(--bg-hover)", color: "var(--text-primary)" }}
              onClick={() => setShowInbox((s) => !s)}
            >
              <div className="row-between">
                <span className="row" style={{ fontWeight: 600, fontSize: 12.5 }}>
                  {showInbox ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  <Inbox size={14} /> Inbox messages ({visibleOrdinaryMessages.length})
                </span>
              </div>
            </button>
            {showInbox && (
              visibleOrdinaryMessages.length === 0 ? (
                !(inboxState.loading && inboxState.value === undefined) &&
                !(inboxState.failure && inboxState.value === undefined) && (
                  <div className="small muted" style={{ padding: "4px 10px 6px" }}>
                    {searchQuery ? "No inbox messages match your search." : "No ordinary inbox messages."}
                  </div>
                )
              ) : (
                <div style={{ maxHeight: 280, overflowY: "auto", display: "flex", flexDirection: "column", gap: 4, marginTop: 4 }}>
                  {visibleOrdinaryMessages.map((msg, index) => {
                    const msgId = inboxMessageId(msg) ?? `inbox_${index}`;
                    const senderId = inboxMessageSenderId(msg);
                    const senderName = senderId ? resolveEntityLabel(senderId) : "Unknown sender";
                    const kindLabel = inboxMessageKindLabel(msg);
                    const unread = inboxMessageIsUnread(msg);
                    const content = inboxMessageContent(msg);
                    const isSelected = !showingAssistant && selectedInboxMessageId === msgId;
                    return (
                      <button
                        key={msgId}
                        type="button"
                        data-testid={`inbox-message-${msgId}`}
                        className={`list-row ${isSelected ? "active" : ""}`}
                        style={{ border: "1px solid var(--border)" }}
                        onClick={() => {
                          setShowingAssistant(false);
                          setSelectedRoomId(undefined);
                          setSelectedInboxMessageId(msgId);
                        }}
                      >
                        <div className="row-between" style={{ gap: 6 }}>
                          <strong className="small" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {senderName}
                          </strong>
                          <span className="small muted" style={{ flexShrink: 0 }}>
                            {formatRelative(asNumber(msg.created_at))}
                          </span>
                        </div>
                        <div className="row wrap" style={{ gap: 4 }}>
                          {kindLabel && <span className="badge badge-blue">{kindLabel}</span>}
                          {asBool(msg.urgent) && <span className="badge badge-orange">Urgent</span>}
                          {unread && <span className="badge badge-accent">Unread</span>}
                        </div>
                        <div
                          className="small"
                          style={{
                            color: "var(--text-secondary)",
                            wordBreak: "break-word",
                            whiteSpace: "pre-wrap",
                            display: "-webkit-box",
                            WebkitLineClamp: 3,
                            WebkitBoxOrient: "vertical",
                            overflow: "hidden",
                          }}
                        >
                          {content}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )
            )}
          </section>

          {/* Room List */}
          <section aria-label="Rooms" data-testid="rooms-section">
            <div className="small muted" style={{ fontWeight: 600, padding: "4px 8px 2px", fontSize: 11.5 }}>
              Rooms ({filteredRooms.length})
            </div>
            {filteredRooms.map((room) => {
              const id = asString(room.id) ?? "";
              const kind = asString(room.kind) ?? "direct";
              const unread = asNumber(room.unread_count) ?? 0;
              const mentions = asNumber(room.mention_count) ?? 0;
              return (
                <button
                  key={id}
                  type="button"
                  data-testid={`room-row-${id}`}
                  className={`list-row ${isIntentionallyOpenedRoom && selectedRoomId === id ? "active" : ""}`}
                  onClick={() => {
                    setShowingAssistant(false);
                    setSelectedInboxMessageId(undefined);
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
          </section>
        </div>
      </div>

      {/* Right Pane: AI Assistant OR Passive Inbox Detail OR Active Room */}
      {showingAssistant && isFounder ? (
        <div style={{ flex: 1, minWidth: 0, display: "flex" }}>
          <ChatWorkspace />
        </div>
      ) : selectedInboxMessage ? (
        (() => {
          const detailSenderId = inboxMessageSenderId(selectedInboxMessage);
          const detailSenderName = detailSenderId ? resolveEntityLabel(detailSenderId) : "Unknown sender";
          const detailRecipientId = inboxMessageRecipientId(selectedInboxMessage) || snapshot.actor?.id || "";
          const detailIsAlert = isProtectedInboxAlert(selectedInboxMessage);
          const detailKindLabel = detailIsAlert
            ? inboxAlertCategoryLabel(selectedInboxMessage)
            : (inboxMessageKindLabel(selectedInboxMessage) ?? "Direct");
          const detailState = asString(selectedInboxMessage.state);
          const detailUnread = inboxMessageIsUnread(selectedInboxMessage);
          const detailContent = inboxMessageContent(selectedInboxMessage);
          const detailAttachments = inboxMessageAttachmentIds(selectedInboxMessage);
          const detailRequest = asObject(selectedInboxMessage.request);
          const detailRequestAction = asObject(detailRequest?.action);
          const detailRequestTaskId = asString(detailRequestAction?.task_id);
          const detailRequestProjectId = asString(detailRequestAction?.project_id);
          const detailProvider = inboxAlertProvider(selectedInboxMessage);
          const detailExpiresAt = asNumber(selectedInboxMessage.expires_at);
          const detailReadAt = asNumber(selectedInboxMessage.read_at);

          return (
            <div className="split-detail" data-testid="inbox-detail-pane">
              <div
                className="row-between wrap"
                style={{ padding: "12px 18px", borderBottom: "1px solid var(--border)", background: "var(--bg-card)" }}
              >
                <div className="row wrap">
                  <strong>{detailSenderName}</strong>
                  <StateBadge text={detailKindLabel} />
                  {detailState && <StateBadge text={detailState} />}
                  {asBool(selectedInboxMessage.urgent) && <span className="badge badge-orange">Urgent</span>}
                  {detailProvider && <span className="badge badge-neutral">{detailProvider}</span>}
                  <span className={`badge ${detailUnread ? "badge-accent" : "badge-neutral"}`}>
                    {detailUnread ? "Unread" : "Read"}
                  </span>
                </div>
                <div className="row wrap">
                  {detailSenderId && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => navigate("agents", { agentId: detailSenderId })}
                    >
                      Agent
                    </button>
                  )}
                  {detailIsAlert && detailSenderId && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() =>
                        openHumanHelp({
                          agentId: detailSenderId,
                          agentName: detailSenderName,
                          helpMessageId: inboxMessageId(selectedInboxMessage),
                          provider: detailProvider,
                        })
                      }
                    >
                      <LifeBuoy size={13} /> Help {detailSenderName}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => setSelectedInboxMessageId(undefined)}
                  >
                    <X size={14} /> Close
                  </button>
                </div>
              </div>

              <div className="scroll-page">
                <div className="page-container" style={{ maxWidth: 820 }}>
                  <div className="card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                    <div className="row-between wrap small muted">
                      <span>
                        From <strong>{detailSenderName}</strong>
                        {detailRecipientId ? ` to ${resolveEntityLabel(detailRecipientId)}` : ""}
                      </span>
                      <div className="row wrap">
                        <EntityTimestamp seconds={asNumber(selectedInboxMessage.created_at)} label="Received" />
                        {detailReadAt !== undefined && detailReadAt > 0 && (
                          <EntityTimestamp seconds={detailReadAt} label="Read" />
                        )}
                        {detailExpiresAt !== undefined && detailExpiresAt > 0 && (
                          <EntityTimestamp seconds={detailExpiresAt} label="Expires" />
                        )}
                      </div>
                    </div>

                    <MarkdownContent text={detailContent} attachments={detailAttachments} />

                    {detailAttachments.length > 0 && (
                      <div className="row wrap">
                        {detailAttachments.map((fid) => (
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

                    {detailRequest && (
                      <div className="card" style={{ padding: 12, background: "var(--bg-elevated)" }}>
                        <div className="row-between wrap">
                          <strong className="small">Operational request</strong>
                          {asString(detailRequest.state) && (
                            <StateBadge text={asString(detailRequest.state)!} />
                          )}
                        </div>
                        <div className="row wrap small muted" style={{ marginTop: 6 }}>
                          {asString(detailRequestAction?.kind) && (
                            <span>Action: {asString(detailRequestAction?.kind)}</span>
                          )}
                          {detailRequestProjectId && (
                            <EntityLinkButton reference={{ kind: "project", id: detailRequestProjectId }} />
                          )}
                          {detailRequestTaskId && (
                            <EntityLinkButton reference={{ kind: "task", id: detailRequestTaskId }} />
                          )}
                        </div>
                        {asString(detailRequest.reason) && (
                          <div className="small muted" style={{ marginTop: 6 }}>
                            {asString(detailRequest.reason)}
                          </div>
                        )}
                        <div className="small muted" style={{ marginTop: 6 }}>
                          Viewing passively does not acknowledge, accept, defer, or decline this request.
                        </div>
                      </div>
                    )}

                    {!detailRequest && (
                      <div className="small muted">
                        Passive view only — viewing inbox items does not send a read receipt or change message state.
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </div>
          );
        })()
      ) : isIntentionallyOpenedRoom && activeRoom ? (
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
          <div className="chat-timeline" data-testid="room-timeline">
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
                disabled={!manualAvailable}
                placeholder={
                  manualAvailable
                    ? "Write a message... (Enter to send, Shift+Enter for newline)"
                    : "Sending requires Manual mode..."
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
                disabled={!manualAvailable || (!composerText.trim() && queuedAttachments.length === 0)}
                onClick={() => void handleSend()}
              >
                <Send size={14} /> Send
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="scroll-page" style={{ display: "flex", alignItems: "center", justifyContent: "center" }}>
          <span className="muted">Select an inbox message, alert, or room to view.</span>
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
              <button type="button" className="btn btn-primary" onClick={() => void handleCreateRoom()}>
                Open Chat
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
                        disabled={!manualAvailable}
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
