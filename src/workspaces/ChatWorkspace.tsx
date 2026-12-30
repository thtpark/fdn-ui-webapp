import React, { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  KeyRound,
  Plus,
  RefreshCw,
  Send,
  ShieldAlert,
  Trash2,
  XCircle,
} from "lucide-react";
import type { ChatProviderId, ChatProviderOption } from "@shared/types";
import { formatErrorMessage } from "@shared/types";
import { useApp } from "../state/AppContext";
import { ErrorNotice, formatRelative, StateBadge } from "../components/Common";
import { MarkdownContent } from "../components/MarkdownContent";

const STARTER_PROMPTS = [
  "Summarize awaiting-verification tasks and active agents",
  "Check credit usage across agents this month",
  "Create task: Verify Linux Electron .deb package",
  "Delete temp files (test destructive Founder confirmation)",
];

function isProviderSubmittable(provider: ChatProviderOption | undefined): boolean {
  return Boolean(
    provider &&
      provider.ready &&
      provider.chatSupported !== false &&
      provider.models.length > 0,
  );
}

export const ChatWorkspace: React.FC = () => {
  const {
    snapshot,
    isFounder,
    chatProviders,
    refreshChatProviders,
    chats,
    selectedChatId,
    setSelectedChatId,
    createChat,
    deleteChat,
    sendChatPrompt,
    confirmChatAction,
    navigate,
  } = useApp();

  const [provider, setProvider] = useState<ChatProviderId>(snapshot.preview ? "copilot" : "local");
  const [userPickedProvider, setUserPickedProvider] = useState(false);
  const [model, setModel] = useState(snapshot.preview ? "claude-sonnet-4.5" : "");
  const [prompt, setPrompt] = useState("");
  const [search, setSearch] = useState("");
  const [sending, setSending] = useState(false);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);

  const connectionKey = `${snapshot.connected ? "1" : "0"}:${snapshot.preview ? "preview" : "connected"}:${snapshot.binding?.instance_id ?? ""}:${snapshot.binding?.agent_id ?? ""}:${snapshot.binding?.generation ?? ""}`;

  useEffect(() => {
    setUserPickedProvider(false);
    setProvider(snapshot.preview ? "copilot" : "local");
    setModel(snapshot.preview ? "claude-sonnet-4.5" : "");
  }, [connectionKey, snapshot.preview]);

  useEffect(() => {
    void refreshChatProviders();
  }, [refreshChatProviders, connectionKey]);

  useEffect(() => {
    if (chatProviders.length === 0 || userPickedProvider) return;
    const current = chatProviders.find((p) => p.id === provider);
    if (!isProviderSubmittable(current)) {
      const firstReady = chatProviders.find((p) => isProviderSubmittable(p));
      if (firstReady) {
        if (firstReady.id !== provider) {
          setProvider(firstReady.id);
        }
        if (firstReady.models.length > 0 && !firstReady.models.includes(model)) {
          setModel(firstReady.models[0]);
        }
      } else if (!current) {
        const preferredDefault =
          chatProviders.find((p) => p.id === (snapshot.preview ? "copilot" : "local")) ??
          chatProviders[0];
        if (preferredDefault && preferredDefault.id !== provider) {
          setProvider(preferredDefault.id);
        }
      }
    }
  }, [chatProviders, provider, model, userPickedProvider, snapshot.preview]);

  const activeProvider = useMemo(
    () => chatProviders.find((p) => p.id === provider),
    [chatProviders, provider],
  );

  const effectiveModel = useMemo(() => {
    if (!activeProvider || activeProvider.models.length === 0) return "";
    return activeProvider.models.includes(model) ? model : activeProvider.models[0];
  }, [activeProvider, model]);

  const providerReady = isProviderSubmittable(activeProvider) && Boolean(effectiveModel);

  useEffect(() => {
    if (effectiveModel !== model) {
      setModel(effectiveModel);
    }
  }, [effectiveModel, model]);

  const filteredChats = useMemo(() => {
    const q = search.trim().toLowerCase();
    return chats.filter((c) => !q || c.title.toLowerCase().includes(q));
  }, [chats, search]);

  const activeChat = useMemo(
    () => chats.find((c) => c.id === selectedChatId) ?? chats[0],
    [chats, selectedChatId],
  );

  useEffect(() => {
    if (!selectedChatId && chats.length > 0) {
      setSelectedChatId(chats[0].id);
    }
  }, [selectedChatId, chats, setSelectedChatId]);

  if (!isFounder) {
    return (
      <div className="scroll-page">
        <ErrorNotice message="Direct AI Chat is available exclusively to authenticated Founder accounts." />
      </div>
    );
  }

  const handleSend = async (textOverride?: string) => {
    const text = (textOverride ?? prompt).trim();
    if (!text || sending || !providerReady || !activeProvider || !effectiveModel) return;
    setSending(true);
    try {
      let targetId: string | undefined = activeChat?.id;
      if (!targetId) {
        const created = await createChat(activeProvider.id, effectiveModel);
        targetId = created?.id;
      }
      if (!targetId) return;
      const accepted = await sendChatPrompt(targetId, text, activeProvider.id, effectiveModel);
      if (accepted && !textOverride) {
        setPrompt("");
      }
    } finally {
      setSending(false);
    }
  };

  const handleConfirm = async (confirmationId: string, approved: boolean) => {
    if (confirmingId === confirmationId) return;
    setConfirmingId(confirmationId);
    try {
      await confirmChatAction(confirmationId, approved);
    } finally {
      setConfirmingId((cur) => (cur === confirmationId ? null : cur));
    }
  };

  return (
    <div className="split-pane" style={{ flex: 1 }}>
      {/* Local Threads Sidebar */}
      <div className="split-list" style={{ width: 250 }}>
        <div className="split-list-header">
          <div className="row-between">
            <strong className="row">
              <Bot size={15} /> AI Chats
            </strong>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => void createChat(activeProvider?.id ?? provider, effectiveModel)}
            >
              <Plus size={13} /> New
            </button>
          </div>
          <input
            className="input"
            placeholder="Search private chats..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <div className="split-list-body">
          {filteredChats.length === 0 ? (
            <div className="small muted" style={{ padding: 10 }}>
              Private conversations on this computer appear here.
            </div>
          ) : (
            filteredChats.map((c) => (
              <div
                key={c.id}
                className={`list-row ${activeChat?.id === c.id ? "active" : ""}`}
                onClick={() => setSelectedChatId(c.id)}
              >
                <div className="row-between">
                  <strong style={{ fontSize: 13, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {c.title}
                  </strong>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={(e) => {
                      e.stopPropagation();
                      void deleteChat(c.id);
                    }}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
                <div className="row-between small muted">
                  <span className="mono">{c.model ? `${c.provider}/${c.model}` : c.provider}</span>
                  <span>{formatRelative(c.updatedAt)}</span>
                </div>
              </div>
            ))
          )}
        </div>
      </div>

      {/* Main Conversation Area */}
      <div className="split-detail">
        <div
          className="row-between wrap"
          style={{ padding: "10px 16px", borderBottom: "1px solid var(--border)", background: "var(--bg-card)" }}
        >
          <div className="row wrap">
            <select
              aria-label="Chat provider"
              className="select"
              style={{ width: 175 }}
              value={provider}
              onChange={(e) => {
                setUserPickedProvider(true);
                setProvider(e.target.value as ChatProviderId);
              }}
            >
              {chatProviders.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.ready && p.chatSupported !== false
                    ? p.name
                    : p.chatSupported === false
                      ? `${p.name} (Unsupported)`
                      : `${p.name} (Unavailable)`}
                </option>
              ))}
            </select>
            <select
              aria-label="Chat model"
              className="select"
              style={{ width: 200 }}
              value={effectiveModel}
              onChange={(e) => setModel(e.target.value)}
              disabled={!activeProvider || activeProvider.models.length === 0 || activeProvider.chatSupported === false}
            >
              {!activeProvider || activeProvider.models.length === 0 ? (
                <option value="">No models available</option>
              ) : (
                activeProvider.models.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))
              )}
            </select>
            {activeProvider && (
              <StateBadge
                text={
                  providerReady
                    ? "Ready"
                    : activeProvider.chatSupported === false
                      ? "Unsupported"
                      : "Unavailable"
                }
              />
            )}
          </div>
          <div className="row">
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void refreshChatProviders()}
              title="Refresh local providers"
            >
              <RefreshCw size={13} />
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => navigate("providers")}
            >
              <KeyRound size={13} /> Sign in / Manage providers
            </button>
          </div>
        </div>

        {!providerReady && (
          <div
            data-testid="chat-provider-status"
            className="small"
            style={{
              padding: "8px 16px",
              borderBottom: "1px solid var(--border)",
              background: "var(--orange-soft)",
              color: "var(--text)",
            }}
          >
            {!activeProvider
              ? "Checking chat provider readiness..."
              : activeProvider.chatSupported === false
                ? `${activeProvider.name}: ${activeProvider.statusText || "Not supported in connected Founder AI Chat. Select a ready Local (Ollama) provider or use Preview mode."}`
                : `${activeProvider.name}: ${activeProvider.statusText || "Provider is unavailable."}`}
          </div>
        )}

        {/* Turns Timeline */}
        <div className="chat-timeline">
          {!activeChat || activeChat.turns.length === 0 ? (
            <div style={{ maxWidth: 640, margin: "40px auto", textAlign: "center" }}>
              <Bot size={36} style={{ color: "var(--accent)", marginBottom: 10 }} />
              <h2 style={{ margin: "0 0 8px" }}>Founder AI Assistant</h2>
              <p className="muted small">
                Reversible commands and Foundation reads run automatically. Irreversible destructive
                commands pause for explicit <strong>Allow &amp; Run</strong> / <strong>Deny</strong> confirmation.
                Protected human-only flows open native sheets so credentials stay out of model context.
              </p>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginTop: 18 }}>
                {STARTER_PROMPTS.map((sp) => (
                  <button
                    key={sp}
                    type="button"
                    className="card"
                    disabled={!providerReady || sending}
                    style={{
                      cursor: !providerReady || sending ? "not-allowed" : "pointer",
                      opacity: !providerReady || sending ? 0.6 : 1,
                      textAlign: "left",
                      padding: 12,
                      fontSize: 13,
                    }}
                    onClick={() => {
                      if (!providerReady || sending) return;
                      void handleSend(sp);
                    }}
                  >
                    {sp}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            activeChat.turns.map((turn) => (
              <div key={turn.id} style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <div className="msg-bubble mine">
                  <div className="row-between small muted">
                    <strong>Founder</strong>
                    <span>{formatRelative(turn.createdAt)}</span>
                  </div>
                  <div style={{ whiteSpace: "pre-wrap" }}>{turn.prompt}</div>
                </div>

                {/* Executed Actions */}
                {turn.actions.length > 0 && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 6, maxWidth: "85%" }}>
                    {turn.actions.map((act) => (
                      <div
                        key={act.id}
                        className="card"
                        style={{ padding: "8px 12px", background: "var(--bg-elevated)" }}
                      >
                        <div className="row-between">
                          <span className="row small" style={{ fontWeight: 600 }}>
                            {act.state === "completed" ? (
                              <CheckCircle2 size={14} style={{ color: "var(--green)" }} />
                            ) : act.state === "denied" || act.state === "failed" ? (
                              <XCircle size={14} style={{ color: "var(--red)" }} />
                            ) : (
                              <AlertTriangle size={14} style={{ color: "var(--orange)" }} />
                            )}
                            Step {act.step} · {act.summary}
                          </span>
                          <StateBadge text={act.state.replace("_", " ")} />
                        </div>
                        {act.operationId && (
                          <div className="small muted mono" style={{ marginTop: 4 }}>
                            Proposal: {act.operationId}
                          </div>
                        )}
                        {(act.result || act.detail) && (
                          <div className="small muted" style={{ marginTop: 4 }}>
                            {formatErrorMessage(act.result ?? act.detail, "")}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                {/* Pending Destructive Action Confirmation */}
                {turn.pendingConfirmation && (
                  <div
                    className="card"
                    style={{
                      maxWidth: "85%",
                      borderColor: "var(--orange)",
                      background: "var(--orange-soft)",
                    }}
                  >
                    <div className="row" style={{ fontWeight: 700, color: "var(--orange)", marginBottom: 6 }}>
                      <ShieldAlert size={18} />
                      Founder confirmation required · {turn.pendingConfirmation.title}
                    </div>
                    <p className="small" style={{ margin: "0 0 8px" }}>
                      {turn.pendingConfirmation.reason}
                    </p>
                    <div className="code-block" style={{ marginBottom: 8 }}>
                      {turn.pendingConfirmation.commandPreview}
                    </div>
                    {turn.pendingConfirmation.directory && (
                      <div className="small muted mono" style={{ marginBottom: 8 }}>
                        cwd: {turn.pendingConfirmation.directory}
                      </div>
                    )}
                    <div className="row">
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        disabled={confirmingId === turn.pendingConfirmation.id}
                        onClick={() => void handleConfirm(turn.pendingConfirmation!.id, true)}
                      >
                        Allow &amp; Run
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={confirmingId === turn.pendingConfirmation.id}
                        onClick={() => void handleConfirm(turn.pendingConfirmation!.id, false)}
                      >
                        Deny
                      </button>
                    </div>
                  </div>
                )}

                {/* Assistant Reply */}
                {turn.error || turn.state === "failed" ? (
                  <div style={{ display: "flex", flexDirection: "column", gap: 6, maxWidth: "85%" }}>
                    <div className="row-between small muted">
                      <strong className="row">
                        <Bot size={13} /> {turn.provider} ·{" "}
                        <span className="mono">{turn.model || "no model"}</span>
                      </strong>
                      <StateBadge text="failed" />
                    </div>
                    <ErrorNotice message={formatErrorMessage(turn.error, "Turn failed.")} />
                  </div>
                ) : turn.state === "uncertain" ? (
                  <div
                    className="msg-bubble"
                    role="status"
                    style={{
                      maxWidth: "85%",
                      borderColor: "var(--orange)",
                      background: "var(--orange-soft)",
                    }}
                  >
                    <div className="row-between small muted">
                      <strong className="row">
                        <Bot size={13} /> {turn.provider} · <span className="mono">{turn.model}</span>
                      </strong>
                      <StateBadge text="uncertain" />
                    </div>
                    <MarkdownContent
                      text={
                        turn.reply ||
                        "Execution stopped after an uncertain write. Reconcile the retained proposal in Diagnostics before retrying."
                      }
                    />
                    <div className="row" style={{ marginTop: 8 }}>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => navigate("diagnostics")}
                      >
                        Reconcile in Diagnostics
                      </button>
                    </div>
                  </div>
                ) : turn.reply ? (
                  <div className="msg-bubble" style={{ maxWidth: "85%" }}>
                    <div className="row-between small muted">
                      <strong className="row">
                        <Bot size={13} /> {turn.provider} · <span className="mono">{turn.model}</span>
                      </strong>
                      <StateBadge text={turn.state} />
                    </div>
                    <MarkdownContent text={turn.reply} />
                  </div>
                ) : null}
              </div>
            ))
          )}
        </div>

        {/* Composer */}
        <div className="composer-bar">
          <div className="row" style={{ alignItems: "flex-end" }}>
            <textarea
              className="textarea"
              style={{ minHeight: 44, maxHeight: 160, flex: 1 }}
              rows={2}
              placeholder="Ask Founder AI to inspect tasks, check credit usage, run local builds, or navigate... (Enter to send, Shift+Enter for newline)"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  if (!providerReady || sending) return;
                  void handleSend();
                }
              }}
            />
            <button
              type="button"
              className="btn btn-primary"
              disabled={!prompt.trim() || sending || !providerReady}
              onClick={() => void handleSend()}
            >
              <Send size={14} /> Send
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
