import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  Check,
  KeyRound,
  Keyboard,
  Lock,
  Monitor,
  RefreshCw,
  Shield,
  Terminal,
  Trash2,
  Users,
} from "lucide-react";
import type { ReadQuery } from "@shared/types";
import { asBool, asString } from "@shared/types";
import {
  canActorInspectTargetSharingSessions,
  canActorSelectTargetResources,
  extractConfiguredScreens,
  hasConfiguredVncScreen,
  isAuthorizationClearedFailure,
  parseTargetSharing,
  partitionTargetSharingRecords,
  resolveFreshestTargetAgent,
} from "@shared/sharing";
import { useApp } from "../state/AppContext";
import { EntityTimestamp, ErrorNotice, StateBadge } from "../components/Common";

export const AssistanceWorkspace: React.FC = () => {
  const {
    snapshot,
    agents,
    isFounder,
    manualAvailable,
    writing,
    reconnectVersion,
    setAssistanceAgentId,
    getResource,
    loadResource,
    executeMutation,
    openEditor,
    openProtectedTerminal,
    resolveEntityLabel,
  } = useApp();

  const actor = snapshot.actor;
  const [selectedAgent, setSelectedAgent] = useState("");
  const [provider, setProvider] = useState("copilot");
  const [mode, setMode] = useState<"tmux" | "vnc">("tmux");
  const [allowDesktopFallback, setAllowDesktopFallback] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Pick a valid target agent (Founder -> first non-Founder worker; non-Founder -> self)
  useEffect(() => {
    if (agents.length === 0) {
      if (selectedAgent) setSelectedAgent("");
      return;
    }
    const stillValid =
      selectedAgent && agents.some((a) => asString(a.id) === selectedAgent);
    if (stillValid) return;

    const preferred = actor?.founder
      ? agents.find((a) => !asBool(a.founder)) ?? agents[0]
      : agents.find((a) => asString(a.id) === actor?.id) ?? agents[0];
    setSelectedAgent(asString(preferred?.id) ?? "");
  }, [agents, selectedAgent, actor?.id, actor?.founder]);

  // Keep AppContext observer subscriptions aligned with the selected Assistance target
  useEffect(() => {
    setAssistanceAgentId(selectedAgent);
  }, [selectedAgent, setAssistanceAgentId]);

  useEffect(() => {
    return () => setAssistanceAgentId("");
  }, [setAssistanceAgentId]);

  const canInspectAll = canActorInspectTargetSharingSessions(actor, selectedAgent);
  const canSelectResources = canActorSelectTargetResources(actor, selectedAgent);

  const buildTargetRefreshQueries = useCallback(
    (targetId: string): ReadQuery[] => {
      const list: ReadQuery[] = [{ kind: "grants" }, { kind: "sessions" }];
      if (targetId) {
        list.push({ kind: "agent", id: targetId });
        list.push({ kind: "sharing", id: targetId });
        if (canActorInspectTargetSharingSessions(actor, targetId)) {
          list.push({ kind: "sharingSessions", id: targetId });
        }
      }
      return list;
    },
    [actor],
  );

  const reloadTargetSharing = useCallback(
    (targetId: string) => {
      setNowMs(Date.now());
      const queries = buildTargetRefreshQueries(targetId);
      for (const q of queries) {
        void loadResource(q);
      }
    },
    [buildTargetRefreshQueries, loadResource],
  );

  // Load target sharing contract & session state on mount, target switch, or actor authority change
  useEffect(() => {
    if (!snapshot.connected) return;
    reloadTargetSharing(selectedAgent);
  }, [
    snapshot.connected,
    selectedAgent,
    actor?.id,
    actor?.founder,
    actor?.active,
    reloadTargetSharing,
  ]);

  // Refresh local clock baseline whenever a live reconnect completes
  useEffect(() => {
    if (reconnectVersion > 0) {
      setNowMs(Date.now());
    }
  }, [reconnectVersion]);

  const agentsState = getResource({ kind: "agents" });
  const agentState = selectedAgent
    ? getResource({ kind: "agent", id: selectedAgent })
    : { loading: false, warnings: [] };
  const sharingState = selectedAgent
    ? getResource({ kind: "sharing", id: selectedAgent })
    : { loading: false, warnings: [] };
  const sharingSessionsState =
    selectedAgent && canInspectAll
      ? getResource({ kind: "sharingSessions", id: selectedAgent })
      : { loading: false, warnings: [] };
  const sessionsState = getResource({ kind: "sessions" });
  const grantsState = getResource({ kind: "grants" });

  const targetAgent = resolveFreshestTargetAgent(selectedAgent, agentsState, agentState);
  const configuredScreens = extractConfiguredScreens(targetAgent);
  const hasConfiguredScreen = hasConfiguredVncScreen(configuredScreens);

  // Never preserve stale VNC mode when switching to a headless target
  useEffect(() => {
    if (!hasConfiguredScreen) {
      if (mode === "vnc") setMode("tmux");
      if (allowDesktopFallback) setAllowDesktopFallback(false);
    }
  }, [hasConfiguredScreen, mode, allowDesktopFallback]);

  const sharing = useMemo(() => {
    if (sharingState.failure) return null;
    return parseTargetSharing(sharingState.value, selectedAgent);
  }, [sharingState.failure, sharingState.value, selectedAgent]);

  const partitioned = useMemo(
    () =>
      partitionTargetSharingRecords({
        targetAgentId: selectedAgent,
        actor,
        sharing,
        sharingState,
        sharingSessionsState,
        sessionsState,
        grantsState,
        nowMs,
      }),
    [
      selectedAgent,
      actor,
      sharing,
      sharingState,
      sharingSessionsState,
      sessionsState,
      grantsState,
      nowMs,
    ],
  );

  const {
    activeViewers,
    inputLeases,
    sharingApprovals,
    assistanceGrants,
    otherTargetGrantCount,
    hasActiveInputGrant,
    nextExpiryAtMs,
  } = partitioned;

  const hasTimedExpiry = nextExpiryAtMs !== null;

  // Refresh countdown labels every 15s while any timed session or grant is active
  useEffect(() => {
    if (!hasTimedExpiry) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [hasTimedExpiry]);

  // Schedule an exact local refresh at the earliest upcoming server-relative expiry deadline
  useEffect(() => {
    if (nextExpiryAtMs === null) return;
    let timer: number | undefined;
    const schedule = () => {
      const current = Date.now();
      const delay = nextExpiryAtMs - current;
      if (delay <= 0) {
        setNowMs(current);
        return;
      }
      const boundedDelay = Math.min(delay, 2_147_483_647);
      timer = window.setTimeout(() => {
        const firedAt = Date.now();
        if (firedAt < nextExpiryAtMs) {
          schedule();
          return;
        }
        setNowMs(firedAt);
      }, boundedDelay);
    };
    schedule();
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [nextExpiryAtMs]);

  const terminalNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const t of sharing?.terminals ?? []) {
      map.set(t.id, t.name);
    }
    return map;
  }, [sharing]);

  const screenNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of configuredScreens) {
      map.set(s.id, s.name);
    }
    return map;
  }, [configuredScreens]);

  const founderAgentIds = useMemo(() => {
    const ids = new Set<string>();
    for (const a of agents) {
      const id = asString(a.id);
      if (id && asBool(a.founder)) ids.add(id);
    }
    return ids;
  }, [agents]);

  const sharingAccessDenied = isAuthorizationClearedFailure(sharingState.failureCode);
  const viewerSourceState = canInspectAll ? sharingSessionsState : sessionsState;
  const refreshQueries = useMemo(
    () => buildTargetRefreshQueries(selectedAgent),
    [buildTargetRefreshQueries, selectedAgent],
  );

  const canModifySelectionNow =
    canSelectResources &&
    !writing &&
    sharing !== null &&
    sharing.revision >= 1 &&
    !hasActiveInputGrant;

  const selectTerminal = async (terminalId: string, isProtected: boolean) => {
    if (!selectedAgent || !sharing || !canModifySelectionNow) return;
    await executeMutation(
      {
        kind: "sharingSelect",
        target: selectedAgent,
        revision: sharing.revision,
        body: {
          mode: "tmux",
          resource_id: terminalId,
          protected: isProtected,
          reason: "Selected terminal from web Assistance",
        },
      },
      { refreshQueries },
    );
  };

  const selectScreen = async (screenId: string) => {
    if (!selectedAgent || !sharing || !canModifySelectionNow) return;
    await executeMutation(
      {
        kind: "sharingSelect",
        target: selectedAgent,
        revision: sharing.revision,
        body: {
          mode: "vnc",
          resource_id: screenId,
          protected: false,
          reason: "Selected screen from web Assistance",
        },
      },
      { refreshQueries },
    );
  };

  const createGrant = async () => {
    if (!selectedAgent) return;
    await executeMutation(
      {
        kind: "assistanceGrant",
        body: {
          agent_id: selectedAgent,
          target_id: selectedAgent,
          requester_id: actor?.id ?? "",
          provider,
          mode,
          purpose: "authentication",
          whole_desktop_fallback: mode === "vnc" && allowDesktopFallback,
          desktop_fallback: mode === "vnc" && allowDesktopFallback,
          reason: "Authorized from web Assistance",
        },
      },
      { refreshQueries },
    );
  };

  const findDelegateSharingGrantId = (requestedMode: "tmux" | "vnc"): string | undefined => {
    if (!actor || actor.founder) return undefined;
    const match = sharingApprovals.find(
      ({ grant }) =>
        grant.requester_id === actor.id &&
        (grant.mode === "both" || grant.mode === requestedMode),
    );
    return match?.grant.id;
  };

  const openShareSession = (requestedMode: "tmux" | "vnc") => {
    if (!selectedAgent) return;
    const grantId = findDelegateSharingGrantId(requestedMode);
    const command = ["share", "open", selectedAgent, "--mode", requestedMode];
    if (grantId) {
      command.push("--grant", grantId);
    }
    if (requestedMode === "tmux") {
      openProtectedTerminal({
        title: `Terminal Session · ${resolveEntityLabel(selectedAgent)}`,
        subtitle: isFounder
          ? "Unified sharing tmux viewer · Permanent until closed"
          : "Time-limited delegate tmux viewer",
        mode: "pty",
        command,
      });
      return;
    }
    openProtectedTerminal({
      title: `Screen Session (noVNC) · ${resolveEntityLabel(selectedAgent)}`,
      subtitle: "Bundled loopback noVNC viewer · Clipboard disabled",
      mode: "vnc",
      command,
    });
  };

  const delegateCanOpenTmux =
    isFounder || Boolean(findDelegateSharingGrantId("tmux"));
  const delegateCanOpenVnc =
    isFounder || Boolean(findDelegateSharingGrantId("vnc"));

  const targetLabel = selectedAgent ? resolveEntityLabel(selectedAgent) : "No target";

  return (
    <div className="scroll-page">
      <div className="page-container">
        <div className="page-heading">
          <div>
            <h1>Sessions &amp; assistance</h1>
            <p className="page-subtitle">
              Inspect selected target sharing resources, active viewers, temporary input leases,
              and assistance grants.
            </p>
          </div>
          <button
            type="button"
            className="btn btn-sm"
            data-testid="refresh-assistance-btn"
            disabled={!snapshot.connected}
            onClick={() => reloadTargetSharing(selectedAgent)}
          >
            <RefreshCw size={13} /> Refresh
          </button>
        </div>

        {/* Target selector & quick actions */}
        <div className="card" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <div className="row-between wrap" style={{ gap: 8 }}>
            <div className="card-title" style={{ marginBottom: 0 }}>
              Target &amp; session controls
            </div>
            <div className="row wrap" style={{ gap: 8 }}>
              <span data-testid="vnc-availability-badge">
                <StateBadge
                  text={
                    hasConfiguredScreen
                      ? `VNC available (${configuredScreens.length} screen${configuredScreens.length === 1 ? "" : "s"})`
                      : "Headless (tmux only)"
                  }
                />
              </span>
              {sharing && sharing.revision >= 1 && (
                <span className="badge badge-neutral mono">
                  sharing rev {sharing.revision} · sel {sharing.selection_revision}
                </span>
              )}
            </div>
          </div>

          <div className="row wrap" style={{ gap: 12 }}>
            <div className="field-group" style={{ flex: 1, minWidth: 180 }}>
              <label className="field-label" htmlFor="assistance-target-select">
                Target agent
              </label>
              <select
                id="assistance-target-select"
                data-testid="assistance-target-select"
                className="select"
                value={selectedAgent}
                onChange={(e) => setSelectedAgent(e.target.value)}
              >
                {agents.map((a) => (
                  <option key={asString(a.id)} value={asString(a.id)}>
                    {asString(a.name)} ({asString(a.mode)})
                  </option>
                ))}
              </select>
            </div>
            <div className="field-group" style={{ flex: 1, minWidth: 150 }}>
              <label className="field-label" htmlFor="assistance-provider-select">
                Provider
              </label>
              <select
                id="assistance-provider-select"
                className="select"
                value={provider}
                onChange={(e) => setProvider(e.target.value)}
              >
                <option value="copilot">Copilot</option>
                <option value="codex">Codex</option>
                <option value="antigravity">Antigravity CLI</option>
              </select>
            </div>
            <div className="field-group" style={{ flex: 1, minWidth: 150 }}>
              <label className="field-label" htmlFor="assistance-mode-select">
                Viewer mode
              </label>
              <select
                id="assistance-mode-select"
                data-testid="assistance-mode-select"
                className="select"
                value={mode}
                onChange={(e) => setMode(e.target.value as "tmux" | "vnc")}
              >
                <option value="tmux">Terminal (tmux)</option>
                <option value="vnc" disabled={!hasConfiguredScreen}>
                  Screen (VNC){hasConfiguredScreen ? "" : " — No configured screen"}
                </option>
              </select>
            </div>
          </div>

          {mode === "vnc" && hasConfiguredScreen && (
            <label className="row small">
              <input
                type="checkbox"
                checked={allowDesktopFallback}
                onChange={(e) => setAllowDesktopFallback(e.target.checked)}
              />
              Explicitly authorize whole-desktop fallback if configured application window is unavailable
            </label>
          )}

          <div className="row wrap">
            {isFounder && (
              <>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={!manualAvailable || !selectedAgent}
                  onClick={() => void createGrant()}
                >
                  <Shield size={13} /> Authorize grant
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={!manualAvailable || !selectedAgent}
                  onClick={() =>
                    openEditor({
                      kind: "signInRequest",
                      target: selectedAgent,
                      contextTitle: resolveEntityLabel(selectedAgent),
                      initial: { provider },
                    })
                  }
                >
                  <KeyRound size={13} /> Request fresh sign-in (15m)
                </button>
              </>
            )}
            <button
              type="button"
              className="btn btn-sm"
              data-testid="open-terminal-btn"
              disabled={!selectedAgent || !delegateCanOpenTmux}
              onClick={() => openShareSession("tmux")}
            >
              <Terminal size={13} /> Open terminal
            </button>
            <button
              type="button"
              className="btn btn-sm"
              data-testid="open-vnc-btn"
              disabled={!selectedAgent || !hasConfiguredScreen || !delegateCanOpenVnc}
              onClick={() => openShareSession("vnc")}
            >
              <Monitor size={13} /> Open VNC
            </button>
          </div>
        </div>

        {/* Selectable Resources (Published Terminals + Configured Screens) */}
        <div
          className="card"
          data-testid="sharing-resources-card"
          style={{ display: "flex", flexDirection: "column", gap: 14 }}
        >
          <div className="row-between wrap" style={{ gap: 8 }}>
            <div>
              <div className="card-title" style={{ marginBottom: 2 }}>
                Selectable resources · {targetLabel}
              </div>
              <div className="small muted">
                Published terminals from the target sharing record and configured screens published
                on the target agent.
              </div>
            </div>
            {!canSelectResources && selectedAgent && (
              <span className="badge badge-neutral" data-testid="selection-readonly-badge">
                <Lock size={12} /> Target or Founder only
              </span>
            )}
          </div>

          {!canSelectResources && selectedAgent && (
            <div className="small muted" data-testid="selection-readonly-notice">
              Read-only view: only Founder or {targetLabel} can select shared terminals or screens.
            </div>
          )}

          {sharingState.failure && (
            <ErrorNotice
              message={
                sharingAccessDenied
                  ? `Sharing state unavailable for ${targetLabel}: ${sharingState.failure}`
                  : `Could not load sharing state for ${targetLabel}: ${sharingState.failure}`
              }
            />
          )}

          {canSelectResources && hasActiveInputGrant && (
            <div className="small" style={{ color: "var(--orange)" }} data-testid="selection-locked-input-notice">
              Resource selection is locked while an input handoff is active. Release input before
              switching terminals or screens.
            </div>
          )}

          {canSelectResources && sharing && sharing.revision < 1 && (
            <div className="small muted" data-testid="selection-unpublished-notice">
              Target has not published sharing state yet (revision 0). Publish sharing on{" "}
              {targetLabel} before changing selection.
            </div>
          )}

          {/* Published Terminals */}
          <div data-testid="published-terminals-section">
            <div className="row-between wrap" style={{ marginBottom: 8 }}>
              <div className="row" style={{ gap: 6 }}>
                <Terminal size={14} />
                <strong>
                  Published terminals ({sharing?.terminals.length ?? 0})
                </strong>
              </div>
              {sharing && (sharing.terminal_backend || sharing.terminal_status) && (
                <span className="small muted mono">
                  {[sharing.terminal_backend, sharing.terminal_status].filter(Boolean).join(" · ")}
                </span>
              )}
            </div>

            {sharingState.failure ? (
              <div className="small muted">No terminals visible while sharing state is unavailable.</div>
            ) : !sharing ? (
              <div className="small muted">
                {sharingState.loading ? "Loading published terminals..." : "No sharing state loaded."}
              </div>
            ) : sharing.terminals.length === 0 ? (
              <div className="small muted">No published terminals on {targetLabel}.</div>
            ) : (
              <div
                data-testid="published-terminals-list"
                style={{ display: "flex", flexDirection: "column", gap: 6 }}
              >
                {sharing.terminals.map((term) => {
                  const isSelected = sharing.terminal_id === term.id;
                  return (
                    <div
                      key={term.id}
                      data-testid={`terminal-row-${term.id}`}
                      className="row-between wrap"
                      style={{
                        padding: "8px 10px",
                        border: "1px solid var(--border)",
                        borderRadius: 8,
                        gap: 8,
                      }}
                    >
                      <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                        <div className="row wrap" style={{ gap: 6 }}>
                          <strong>{term.name}</strong>
                          <span className="mono small muted">{term.id}</span>
                          {isSelected && <StateBadge text="Selected" />}
                          <span className="badge badge-neutral">{term.kind}</span>
                          <span className="badge badge-neutral">
                            {term.can_input ? "Input capable" : "View only"}
                          </span>
                          {term.protected && (
                            <span className="badge badge-orange">Protected · Founder only</span>
                          )}
                        </div>
                      </div>
                      {canSelectResources && (
                        <button
                          type="button"
                          className={`btn btn-sm${isSelected ? "" : " btn-primary"}`}
                          data-testid={`select-terminal-${term.id}`}
                          disabled={!canModifySelectionNow || isSelected}
                          onClick={() => void selectTerminal(term.id, term.protected)}
                        >
                          {isSelected ? (
                            <>
                              <Check size={12} /> Selected
                            </>
                          ) : (
                            "Select terminal"
                          )}
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Configured Screens */}
          <div data-testid="configured-screens-section">
            <div className="row-between wrap" style={{ marginBottom: 8 }}>
              <div className="row" style={{ gap: 6 }}>
                <Monitor size={14} />
                <strong>Configured screens ({configuredScreens.length})</strong>
              </div>
              {sharing?.screen_status && (
                <span className="small muted mono">{sharing.screen_status}</span>
              )}
            </div>

            {configuredScreens.length === 0 ? (
              <div className="small muted" data-testid="no-configured-screens-notice">
                No configured screens published for {targetLabel} — VNC viewing is unavailable
                (tmux only).
              </div>
            ) : (
              <div
                data-testid="configured-screens-list"
                style={{ display: "flex", flexDirection: "column", gap: 6 }}
              >
                {configuredScreens.map((scr) => {
                  const isSelected = sharing?.screen_id === scr.id;
                  return (
                    <div
                      key={scr.id}
                      data-testid={`screen-row-${scr.id}`}
                      className="row-between wrap"
                      style={{
                        padding: "8px 10px",
                        border: "1px solid var(--border)",
                        borderRadius: 8,
                        gap: 8,
                      }}
                    >
                      <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                        <div className="row wrap" style={{ gap: 6 }}>
                          <strong>{scr.name}</strong>
                          <span className="mono small muted">{scr.id}</span>
                          {isSelected && <StateBadge text="Selected" />}
                          <span className="badge badge-neutral">
                            {scr.scope === "desktop" ? "Whole desktop" : "Screen"}
                          </span>
                          <span className="mono small muted">
                            {scr.width}x{scr.height}
                          </span>
                          {scr.primary && <span className="badge badge-blue">Primary</span>}
                        </div>
                        {scr.applications.length > 0 && (
                          <div className="small muted">
                            Applications: {scr.applications.join(", ")}
                          </div>
                        )}
                      </div>
                      {canSelectResources && (
                        <button
                          type="button"
                          className={`btn btn-sm${isSelected ? "" : " btn-primary"}`}
                          data-testid={`select-screen-${scr.id}`}
                          disabled={!canModifySelectionNow || isSelected}
                          onClick={() => void selectScreen(scr.id)}
                        >
                          {isSelected ? (
                            <>
                              <Check size={12} /> Selected
                            </>
                          ) : (
                            "Select screen"
                          )}
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Active Sharing Sessions (Viewers) */}
        <div
          className="card"
          data-testid="sharing-viewers-card"
          style={{ display: "flex", flexDirection: "column", gap: 10 }}
        >
          <div className="row-between wrap" style={{ gap: 8 }}>
            <div className="row" style={{ gap: 6 }}>
              <Users size={15} />
              <div className="card-title" style={{ marginBottom: 0 }}>
                Active sharing sessions ({activeViewers.length})
              </div>
            </div>
            <span className="small muted">
              {canInspectAll
                ? `All active viewers on ${targetLabel}`
                : `Your active viewing sessions on ${targetLabel}`}
            </span>
          </div>

          {viewerSourceState.failure && (
            <ErrorNotice message={`Could not load sharing sessions: ${viewerSourceState.failure}`} />
          )}

          {!viewerSourceState.failure && activeViewers.length === 0 ? (
            <div className="small muted" data-testid="no-active-viewers">
              No active sharing viewers for {targetLabel}.
            </div>
          ) : !viewerSourceState.failure ? (
            <table className="data-table">
              <thead>
                <tr>
                  <th>Viewer</th>
                  <th>Mode &amp; resource</th>
                  <th>State</th>
                  <th>Input</th>
                  <th>Expiry</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {activeViewers.map(({ session, expiry }) => {
                  const isFounderViewer =
                    (!session.grant_id && expiry.permanent) ||
                    founderAgentIds.has(session.requester_id);
                  const resourceId =
                    session.mode === "vnc" ? session.screen_id : session.terminal_id;
                  const resourceLabel =
                    session.mode === "vnc"
                      ? screenNameById.get(resourceId) ?? resourceId
                      : terminalNameById.get(resourceId) ?? resourceId;
                  const canRevokeSession =
                    session.revision > 0 &&
                    (canSelectResources || session.requester_id === actor?.id);
                  const canReleaseInput =
                    canSelectResources &&
                    session.revision > 0 &&
                    (session.input_granted || Boolean(session.input_requested_by));

                  return (
                    <tr key={session.id} data-testid={`viewer-row-${session.id}`}>
                      <td>
                        <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                          <strong>{resolveEntityLabel(session.requester_id)}</strong>
                          <span className="small muted">
                            {isFounderViewer
                              ? "Founder"
                              : `Delegate${session.grant_id ? ` · ${session.grant_id}` : ""}`}
                          </span>
                        </div>
                      </td>
                      <td>
                        <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                          <div className="row wrap" style={{ gap: 4 }}>
                            <span className="mono">{session.mode}</span>
                            {resourceLabel && <span>· {resourceLabel}</span>}
                            {session.desktop_fallback && (
                              <span className="badge badge-orange">Desktop fallback</span>
                            )}
                          </div>
                          <span className="small muted mono">
                            sel rev {session.selection_revision}
                          </span>
                        </div>
                      </td>
                      <td>
                        <StateBadge text={session.state} />
                      </td>
                      <td>
                        {session.input_granted ? (
                          <StateBadge text="Input granted" />
                        ) : session.input_requested_by ? (
                          <span className="badge badge-orange">Input requested</span>
                        ) : (
                          <span className="small muted">View only</span>
                        )}
                      </td>
                      <td data-testid={`viewer-expiry-${session.id}`}>
                        {expiry.permanent ? (
                          <span className="small">No timed expiry (permanent)</span>
                        ) : (
                          <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                            <EntityTimestamp seconds={expiry.expiresAt} />
                            <span className="small muted">{expiry.label}</span>
                          </div>
                        )}
                      </td>
                      <td className="row wrap">
                        {canReleaseInput && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            data-testid={`release-viewer-input-${session.id}`}
                            disabled={writing}
                            onClick={() =>
                              void executeMutation(
                                {
                                  kind: "sharingReleaseInput",
                                  target: session.id,
                                  revision: session.revision,
                                  body: {},
                                },
                                { refreshQueries },
                              )
                            }
                          >
                            Release input
                          </button>
                        )}
                        {canRevokeSession && (
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            data-testid={`revoke-session-${session.id}`}
                            disabled={writing}
                            onClick={() =>
                              void executeMutation(
                                {
                                  kind: "sessionClose",
                                  target: session.id,
                                  revision: session.revision,
                                  body: { action: canSelectResources ? "revoke" : "close" },
                                },
                                { refreshQueries },
                              )
                            }
                          >
                            <Trash2 size={12} /> {canSelectResources ? "Revoke" : "Close"}
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          ) : null}
        </div>

        {/* Input Leases (Strictly separate from viewing sessions and assistance grants) */}
        <div
          className="card"
          data-testid="input-leases-card"
          style={{ display: "flex", flexDirection: "column", gap: 10 }}
        >
          <div className="row-between wrap" style={{ gap: 8 }}>
            <div className="row" style={{ gap: 6 }}>
              <Keyboard size={15} />
              <div className="card-title" style={{ marginBottom: 0 }}>
                Input leases ({inputLeases.length})
              </div>
            </div>
            <span className="small muted">
              Temporary input handoffs (purpose: sharing-input) · Separate from viewing sessions and
              assistance grants
            </span>
          </div>

          {inputLeases.length === 0 ? (
            <div className="small muted" data-testid="no-input-leases">
              No active input leases for {targetLabel}.
            </div>
          ) : (
            <table className="data-table">
              <thead>
                <tr>
                  <th>Requester</th>
                  <th>Parent viewer</th>
                  <th>Mode &amp; resource</th>
                  <th>Status</th>
                  <th>Expiry</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {inputLeases.map(({ session: lease, expiry, status }) => {
                  const resourceId =
                    lease.mode === "vnc" ? lease.screen_id : lease.terminal_id;
                  const resourceLabel =
                    lease.mode === "vnc"
                      ? screenNameById.get(resourceId) ?? resourceId
                      : terminalNameById.get(resourceId) ?? resourceId;
                  const statusLabel =
                    status === "granted"
                      ? "Input granted"
                      : status === "pending"
                        ? "Awaiting target ack"
                        : "Input released";
                  const canManageLease =
                    status !== "released" && canSelectResources && lease.revision > 0;
                  return (
                    <tr key={lease.id} data-testid={`input-lease-row-${lease.id}`}>
                      <td>
                        <strong>{resolveEntityLabel(lease.requester_id)}</strong>
                      </td>
                      <td className="mono small">{lease.parent_session_id || "—"}</td>
                      <td>
                        <span className="mono">{lease.mode}</span>
                        {resourceLabel ? ` · ${resourceLabel}` : ""}
                      </td>
                      <td data-testid={`input-lease-status-${lease.id}`}>
                        <StateBadge text={statusLabel} />
                      </td>
                      <td data-testid={`lease-expiry-${lease.id}`}>
                        {expiry.permanent ? (
                          <span className="small">No timed expiry (permanent)</span>
                        ) : (
                          <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                            <EntityTimestamp seconds={expiry.expiresAt} />
                            <span className="small muted">{expiry.label}</span>
                          </div>
                        )}
                      </td>
                      <td>
                        {status === "released" ? (
                          <span
                            className="small muted"
                            data-testid={`lease-cleanup-${lease.id}`}
                          >
                            Closing on target
                          </span>
                        ) : canManageLease ? (
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            data-testid={`release-lease-${lease.id}`}
                            disabled={writing}
                            onClick={() =>
                              void executeMutation(
                                {
                                  kind: "sessionClose",
                                  target: lease.id,
                                  revision: lease.revision,
                                  body: { action: "revoke" },
                                },
                                { refreshQueries },
                              )
                            }
                          >
                            {status === "pending" ? "Cancel request" : "Release lease"}
                          </button>
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>

        {/* Delegate Sharing Approvals (purpose === "sharing") */}
        <div
          className="card"
          data-testid="sharing-approvals-card"
          style={{ display: "flex", flexDirection: "column", gap: 10 }}
        >
          <div className="row-between wrap" style={{ gap: 8 }}>
            <div className="card-title" style={{ marginBottom: 0 }}>
              Delegate sharing approvals ({sharingApprovals.length})
            </div>
            <span className="small muted">
              Fixed-expiry Founder approvals (max 24h) for delegate viewing on {targetLabel}
            </span>
          </div>

          {sharingApprovals.length === 0 ? (
            <div className="small muted" data-testid="no-sharing-approvals">
              No active delegate sharing approvals for {targetLabel}.
            </div>
          ) : (
            <table className="data-table">
              <thead>
                <tr>
                  <th>Delegate</th>
                  <th>Mode</th>
                  <th>State</th>
                  <th>Expires</th>
                  <th>Reason</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {sharingApprovals.map(({ grant, expiry }) => (
                  <tr key={grant.id} data-testid={`sharing-approval-row-${grant.id}`}>
                    <td>
                      <strong>{resolveEntityLabel(grant.requester_id)}</strong>
                    </td>
                    <td>
                      <div className="row wrap" style={{ gap: 4 }}>
                        <span className="mono">{grant.mode}</span>
                        {grant.desktop_fallback && (
                          <span className="badge badge-orange">Desktop fallback</span>
                        )}
                      </div>
                    </td>
                    <td>
                      <StateBadge text="active" />
                    </td>
                    <td data-testid={`sharing-approval-expiry-${grant.id}`}>
                      <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                        <EntityTimestamp seconds={expiry.expiresAt} />
                        <span className="small muted">{expiry.label}</span>
                      </div>
                    </td>
                    <td className="small muted">{grant.reason || "—"}</td>
                    <td>
                      {isFounder && (
                        <button
                          type="button"
                          className="btn btn-sm btn-danger"
                          data-testid={`revoke-sharing-grant-${grant.id}`}
                          disabled={!manualAvailable}
                          onClick={() =>
                            void executeMutation(
                              {
                                kind: "sharingRevoke",
                                target: grant.id,
                                revision: grant.revision,
                                body: { reason: "Revoked by Founder from Assistance workspace" },
                              },
                              { refreshQueries },
                            )
                          }
                        >
                          <Trash2 size={12} /> Revoke
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        {/* Assistance Grants (purpose !== "sharing", strictly separate from input leases & sharing) */}
        <div
          className="card"
          data-testid="assistance-grants-card"
          style={{ display: "flex", flexDirection: "column", gap: 10 }}
        >
          <div className="row-between wrap" style={{ gap: 8 }}>
            <div className="card-title" style={{ marginBottom: 0 }}>
              Active assistance grants ({assistanceGrants.length})
            </div>
            <span className="small muted">
              Authentication and terminal assistance grants for {targetLabel} (separate from sharing
              and input leases)
            </span>
          </div>

          {grantsState.failure && (
            <ErrorNotice message={`Could not load grants: ${grantsState.failure}`} />
          )}

          {!grantsState.failure && assistanceGrants.length === 0 ? (
            <div className="small muted" data-testid="no-assistance-grants">
              No active assistance grants for {targetLabel}.
            </div>
          ) : !grantsState.failure ? (
            <table className="data-table">
              <thead>
                <tr>
                  <th>Purpose</th>
                  <th>Provider</th>
                  <th>Mode</th>
                  <th>State</th>
                  <th>Expires</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {assistanceGrants.map(({ grant, expiry }) => (
                  <tr key={grant.id} data-testid={`assistance-grant-row-${grant.id}`}>
                    <td>{grant.purpose}</td>
                    <td className="mono">{grant.provider || "—"}</td>
                    <td className="mono">{grant.mode}</td>
                    <td>
                      <StateBadge text="active" />
                    </td>
                    <td data-testid={`assistance-grant-expiry-${grant.id}`}>
                      {expiry.permanent ? (
                        <span className="small muted">{expiry.label}</span>
                      ) : (
                        <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                          <EntityTimestamp seconds={expiry.expiresAt} />
                          <span className="small muted">{expiry.label}</span>
                        </div>
                      )}
                    </td>
                    <td className="row wrap">
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() =>
                          openProtectedTerminal({
                            title: `Assistance · ${resolveEntityLabel(grant.target_id)}`,
                            subtitle: `Grant ${grant.id} · 5-minute TTL`,
                            mode: grant.mode === "vnc" ? "vnc" : "pty",
                            command: ["assistance", "open", grant.id, "--ttl", "300"],
                          })
                        }
                      >
                        Open
                      </button>
                      {isFounder && (
                        <button
                          type="button"
                          className="btn btn-sm btn-danger"
                          data-testid={`revoke-assistance-grant-${grant.id}`}
                          disabled={!manualAvailable}
                          onClick={() =>
                            void executeMutation(
                              {
                                kind: "assistanceRevoke",
                                target: grant.id,
                                revision: grant.revision,
                                body: { reason: "Revoked by Founder from Assistance workspace" },
                              },
                              { refreshQueries },
                            )
                          }
                        >
                          <Trash2 size={12} /> Revoke
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : null}

          {otherTargetGrantCount > 0 && (
            <div className="small muted" data-testid="other-target-grants-footnote">
              {otherTargetGrantCount} active grant{otherTargetGrantCount === 1 ? "" : "s"} on other
              targets {otherTargetGrantCount === 1 ? "is" : "are"} hidden while inspecting{" "}
              {targetLabel}.
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
