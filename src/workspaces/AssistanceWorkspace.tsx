import React, { useEffect, useMemo, useState } from "react";
import { KeyRound, Monitor, Shield, Terminal, Trash2 } from "lucide-react";
import {
  assistanceGrantPayloadToJSON,
  buildAssistanceGrantPayload,
  collectAdvertisedScreens,
  getAgentPublishedScreens,
  type AssistanceMode,
  type AssistancePurpose,
} from "@shared/assistanceGrant";
import { asBool, asNumber, asString, extractItems } from "@shared/types";
import { useApp } from "../state/AppContext";
import { EntityTimestamp, ErrorNotice, StateBadge } from "../components/Common";

function formatFixedDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s fixed`;
  if (seconds % 3600 === 0) return `${seconds / 3600}h fixed`;
  if (seconds % 60 === 0) return `${seconds / 60}m fixed`;
  return `${seconds}s fixed`;
}

export const AssistanceWorkspace: React.FC = () => {
  const {
    snapshot,
    agents,
    projects,
    isFounder,
    manualAvailable,
    writing,
    getResource,
    loadResource,
    executeMutation,
    openEditor,
    openProtectedTerminal,
    resolveEntityLabel,
  } = useApp();

  const [requesterId, setRequesterId] = useState("");
  const [targetId, setTargetId] = useState("");
  const [purpose, setPurpose] = useState<AssistancePurpose>("authentication");
  const [mode, setMode] = useState<AssistanceMode>("tmux");
  const [provider, setProvider] = useState("copilot");
  const [projectId, setProjectId] = useState("");
  const [durationSeconds, setDurationSeconds] = useState("");
  const [screenId, setScreenId] = useState("");
  const [applicationId, setApplicationId] = useState("");
  const [desktopFallback, setDesktopFallback] = useState(false);
  const [reason, setReason] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [formSuccess, setFormSuccess] = useState<string | null>(null);

  useEffect(() => {
    void loadResource({ kind: "grants" });
    void loadResource({ kind: "sessions" });
    void loadResource({ kind: "screens" });
  }, []);

  const activeAgents = useMemo(
    () => agents.filter((a) => asBool(a.active) !== false),
    [agents],
  );
  const activeProjects = useMemo(
    () => projects.filter((p) => !asBool(p.archived)),
    [projects],
  );

  useEffect(() => {
    if (
      activeAgents.length > 0 &&
      (!requesterId || !activeAgents.some((a) => asString(a.id) === requesterId))
    ) {
      const actorId = snapshot.actor?.id;
      const actorEntry = actorId ? activeAgents.find((a) => asString(a.id) === actorId) : undefined;
      const founderEntry = activeAgents.find((a) => asBool(a.founder));
      const initial = actorEntry ?? founderEntry ?? activeAgents[0];
      setRequesterId(asString(initial?.id) ?? "");
    }
  }, [requesterId, activeAgents, snapshot.actor?.id]);

  useEffect(() => {
    if (
      activeAgents.length > 0 &&
      (!targetId || !activeAgents.some((a) => asString(a.id) === targetId))
    ) {
      const worker = activeAgents.find((a) => !asBool(a.founder)) ?? activeAgents[0];
      setTargetId(asString(worker?.id) ?? "");
    }
  }, [targetId, activeAgents]);

  const grantsState = getResource({ kind: "grants" });
  const grants = extractItems(grantsState.value);
  const screensFallback = extractItems(getResource({ kind: "screens" }).value);

  const requesterAgent = useMemo(
    () => activeAgents.find((a) => asString(a.id) === requesterId),
    [activeAgents, requesterId],
  );
  const targetAgent = useMemo(
    () => activeAgents.find((a) => asString(a.id) === targetId),
    [activeAgents, targetId],
  );
  const targetScreens = useMemo(
    () => getAgentPublishedScreens(targetAgent, screensFallback),
    [targetAgent, screensFallback],
  );
  const advertisedScreens = useMemo(
    () => collectAdvertisedScreens(agents, screensFallback),
    [agents, screensFallback],
  );

  const hasRealScreen = targetScreens.length > 0;
  const requesterIsFounder = requesterAgent ? asBool(requesterAgent.founder) === true : isFounder;
  const durationRequired = purpose === "sharing" || !requesterIsFounder;
  const selectedScreen = useMemo(
    () => targetScreens.find((s) => s.id === screenId),
    [targetScreens, screenId],
  );
  const showDisplayScope = purpose !== "sharing" && mode === "vnc";
  const showDesktopFallback =
    (showDisplayScope && selectedScreen?.scope === "desktop") ||
    (purpose === "sharing" && (mode === "vnc" || mode === "both"));

  useEffect(() => {
    if (purpose !== "sharing" && mode === "both") {
      setMode("tmux");
      setDesktopFallback(false);
    } else if (purpose !== "sharing" && mode === "vnc" && !hasRealScreen) {
      setMode("tmux");
      setDesktopFallback(false);
    }
  }, [purpose, mode, hasRealScreen]);

  useEffect(() => {
    if (targetScreens.length === 0) {
      if (screenId) setScreenId("");
      if (applicationId) setApplicationId("");
      setDesktopFallback(false);
      return;
    }
    if (!targetScreens.some((s) => s.id === screenId)) {
      const preferred = targetScreens.find((s) => s.primary) ?? targetScreens[0];
      setScreenId(preferred.id);
      setApplicationId("");
      setDesktopFallback(false);
    }
  }, [targetScreens, screenId, applicationId]);

  useEffect(() => {
    if (!selectedScreen) {
      if (applicationId) setApplicationId("");
      return;
    }
    if (applicationId && !selectedScreen.applications.includes(applicationId)) {
      setApplicationId("");
    }
    if (selectedScreen.scope !== "desktop" && purpose !== "sharing") {
      setDesktopFallback(false);
    }
  }, [selectedScreen, applicationId, purpose]);

  const createGrant = async () => {
    setFormError(null);
    setFormSuccess(null);
    if (!isFounder) {
      setFormError("Only an authenticated Founder can issue assistance grants.");
      return;
    }

    const built = buildAssistanceGrantPayload(
      {
        requesterId,
        targetId,
        purpose,
        mode,
        provider: purpose === "authentication" ? provider : "",
        projectId,
        reason,
        durationSeconds,
        screenId: showDisplayScope ? screenId : "",
        applicationId: showDisplayScope ? applicationId : "",
        desktopFallback: showDesktopFallback ? desktopFallback : false,
      },
      {
        requesterAgent,
        targetAgent,
        targetScreens,
        projects,
      },
    );

    if (!built.ok) {
      setFormError(built.error);
      return;
    }

    const res = await executeMutation(
      {
        kind: "assistanceGrant",
        body: assistanceGrantPayloadToJSON(built.payload),
      },
      { refreshQueries: [{ kind: "grants" }] },
    );
    if (!res.ok) {
      setFormError(res.error ?? "Failed to authorize assistance grant.");
      return;
    }
    setReason("");
    setFormSuccess("Assistance grant authorized.");
  };

  const revokeGrant = async (grantId: string, revision?: number) => {
    setFormError(null);
    setFormSuccess(null);
    const res = await executeMutation(
      {
        kind: "assistanceRevoke",
        target: grantId,
        revision,
        body: { reason: "Revoked by Founder from Assistance workspace" },
      },
      { refreshQueries: [{ kind: "grants" }] },
    );
    if (!res.ok) {
      setFormError(res.error ?? "Failed to revoke assistance grant.");
      return;
    }
    setFormSuccess("Assistance grant revoked.");
  };

  return (
    <div className="scroll-page">
      <div className="page-container">
        <div className="page-heading">
          <div>
            <h1>Sessions &amp; assistance</h1>
            <p className="page-subtitle">
              Unified protected terminal (tmux) and loopback noVNC screen sharing, plus Founder assistance grants.
            </p>
          </div>
        </div>

        <div className="card" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <div className="card-title">Authorize &amp; open protected session</div>
          {!isFounder && (
            <div className="small muted">
              Only an authenticated Founder can authorize or revoke assistance grants.
            </div>
          )}
          <div className="row wrap" style={{ gap: 12 }}>
            <div className="field-group" style={{ flex: 1, minWidth: 180 }}>
              <label className="field-label" htmlFor="grant-requester">Requester</label>
              <select
                id="grant-requester"
                className="select"
                value={requesterId}
                onChange={(e) => {
                  setRequesterId(e.target.value);
                  setFormError(null);
                }}
              >
                {activeAgents.map((a) => {
                  const id = asString(a.id) ?? "";
                  return (
                    <option key={id} value={id}>
                      {asString(a.name)} ({asBool(a.founder) ? "Founder" : asString(a.mode) ?? "agent"})
                    </option>
                  );
                })}
              </select>
            </div>
            <div className="field-group" style={{ flex: 1, minWidth: 180 }}>
              <label className="field-label" htmlFor="grant-target">Target agent</label>
              <select
                id="grant-target"
                className="select"
                value={targetId}
                onChange={(e) => {
                  setTargetId(e.target.value);
                  setDesktopFallback(false);
                  setFormError(null);
                }}
              >
                {activeAgents.map((a) => {
                  const id = asString(a.id) ?? "";
                  return (
                    <option key={id} value={id}>
                      {asString(a.name)} ({asString(a.mode)})
                    </option>
                  );
                })}
              </select>
            </div>
            <div className="field-group" style={{ flex: 1, minWidth: 160 }}>
              <label className="field-label" htmlFor="grant-purpose">Purpose</label>
              <select
                id="grant-purpose"
                className="select"
                value={purpose}
                onChange={(e) => {
                  setPurpose(e.target.value as AssistancePurpose);
                  setDesktopFallback(false);
                  setFormError(null);
                }}
              >
                <option value="authentication">Authentication</option>
                <option value="terminal">Terminal / display</option>
                <option value="sharing">Delegate sharing</option>
              </select>
            </div>
            <div className="field-group" style={{ flex: 1, minWidth: 160 }}>
              <label className="field-label" htmlFor="grant-mode">Viewer mode</label>
              <select
                id="grant-mode"
                className="select"
                value={mode}
                onChange={(e) => {
                  setMode(e.target.value as AssistanceMode);
                  setDesktopFallback(false);
                  setFormError(null);
                }}
              >
                <option value="tmux">Terminal (tmux)</option>
                <option value="vnc" disabled={purpose !== "sharing" && !hasRealScreen}>
                  Screen (VNC){purpose !== "sharing" && !hasRealScreen ? " — Headless target" : ""}
                </option>
                {purpose === "sharing" && <option value="both">Both (tmux + VNC)</option>}
              </select>
            </div>
          </div>

          <div className="row wrap" style={{ gap: 12 }}>
            {purpose === "authentication" && (
              <div className="field-group" style={{ flex: 1, minWidth: 160 }}>
                <label className="field-label" htmlFor="grant-provider">Provider</label>
                <select
                  id="grant-provider"
                  className="select"
                  value={provider}
                  onChange={(e) => {
                    setProvider(e.target.value);
                    setFormError(null);
                  }}
                >
                  <option value="">Any provider</option>
                  <option value="copilot">Copilot</option>
                  <option value="codex">Codex</option>
                  <option value="antigravity">Antigravity CLI</option>
                  <option value="local">Local</option>
                </select>
              </div>
            )}
            <div className="field-group" style={{ flex: 1, minWidth: 180 }}>
              <label className="field-label" htmlFor="grant-project">Project scope</label>
              <select
                id="grant-project"
                className="select"
                value={projectId}
                onChange={(e) => {
                  setProjectId(e.target.value);
                  setFormError(null);
                }}
              >
                <option value="">Global (all projects)</option>
                {activeProjects.map((p) => {
                  const pid = asString(p.id) ?? "";
                  return (
                    <option key={pid} value={pid}>
                      {asString(p.name) ?? pid}
                    </option>
                  );
                })}
              </select>
            </div>
            <div className="field-group" style={{ flex: 1, minWidth: 200 }}>
              <label className="field-label" htmlFor="grant-duration">
                Duration (seconds){durationRequired ? " *" : ""}
              </label>
              <input
                id="grant-duration"
                type="text"
                inputMode="numeric"
                className="input"
                value={durationSeconds}
                placeholder={
                  durationRequired
                    ? "Required: 1–86400"
                    : "Optional: 1–86400 (blank = until revoked)"
                }
                onChange={(e) => {
                  setDurationSeconds(e.target.value);
                  setFormError(null);
                }}
              />
              <span className="small muted">
                {durationRequired
                  ? "Fixed delegate/sharing expiry required (1–86400 seconds, max 24h)."
                  : "Leave blank for until revoked, or set 1–86400 seconds for fixed expiry."}
              </span>
            </div>
          </div>

          {showDisplayScope && (
            <div className="row wrap" style={{ gap: 12 }}>
              <div className="field-group" style={{ flex: 1, minWidth: 220 }}>
                <label className="field-label" htmlFor="grant-screen">Published screen *</label>
                <select
                  id="grant-screen"
                  className="select"
                  value={screenId}
                  onChange={(e) => {
                    setScreenId(e.target.value);
                    setApplicationId("");
                    setDesktopFallback(false);
                    setFormError(null);
                  }}
                >
                  {targetScreens.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name} ({s.id} · {s.scope === "desktop" ? "whole-desktop" : "screen-only"})
                    </option>
                  ))}
                </select>
              </div>
              <div className="field-group" style={{ flex: 1, minWidth: 180 }}>
                <label className="field-label" htmlFor="grant-application">Application</label>
                <select
                  id="grant-application"
                  className="select"
                  value={applicationId}
                  onChange={(e) => {
                    setApplicationId(e.target.value);
                    setFormError(null);
                  }}
                >
                  <option value="">Any advertised application</option>
                  {(selectedScreen?.applications ?? []).map((app) => (
                    <option key={app} value={app}>
                      {app}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          )}

          {showDesktopFallback && (
            <label className="row small" htmlFor="grant-desktop-fallback">
              <input
                id="grant-desktop-fallback"
                type="checkbox"
                checked={desktopFallback}
                onChange={(e) => {
                  setDesktopFallback(e.target.checked);
                  setFormError(null);
                }}
              />
              {purpose === "sharing"
                ? "Allow whole-desktop fallback if the target selects a desktop-scoped display"
                : "Explicitly authorize whole-desktop fallback for this desktop-scoped display"}
            </label>
          )}

          <div className="field-group">
            <label className="field-label" htmlFor="grant-reason">Reason *</label>
            <input
              id="grant-reason"
              type="text"
              className="input"
              value={reason}
              placeholder="Explain why this assistance grant is being authorized"
              onChange={(e) => {
                setReason(e.target.value);
                setFormError(null);
              }}
            />
          </div>

          {formError && <ErrorNotice message={formError} />}
          {formSuccess && (
            <div className="small" role="status" style={{ color: "var(--accent)" }}>
              {formSuccess}
            </div>
          )}

          <div className="row wrap">
            {isFounder && (
              <>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={!manualAvailable || writing}
                  onClick={() => void createGrant()}
                >
                  <Shield size={13} /> Authorize grant
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={!manualAvailable || !targetId}
                  onClick={() =>
                    openEditor({
                      kind: "signInRequest",
                      target: targetId,
                      contextTitle: resolveEntityLabel(targetId),
                      initial: { provider: provider || "copilot" },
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
              disabled={!targetId}
              onClick={() =>
                openProtectedTerminal({
                  title: `Terminal Session · ${resolveEntityLabel(targetId)}`,
                  subtitle: "5-minute protected tmux session",
                  mode: "pty",
                  command: ["share", "open", targetId, "--mode", "tmux"],
                })
              }
            >
              <Terminal size={13} /> Open terminal
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={!targetId || !hasRealScreen}
              onClick={() =>
                openProtectedTerminal({
                  title: `Screen Session (noVNC) · ${resolveEntityLabel(targetId)}`,
                  subtitle: "Bundled loopback noVNC viewer · Clipboard disabled",
                  mode: "vnc",
                  command: ["share", "open", targetId, "--mode", "vnc"],
                })
              }
            >
              <Monitor size={13} /> Open VNC
            </button>
          </div>
        </div>

        {/* Active Grants */}
        <div className="card">
          <div className="card-title">
            Active assistance grants ({grants.filter((g) => asBool(g.active)).length})
          </div>
          {grantsState.failure && <ErrorNotice message={grantsState.failure} />}
          {grants.length === 0 ? (
            <div className="small muted">No assistance grants.</div>
          ) : (
            <table className="data-table">
              <thead>
                <tr>
                  <th>Requester</th>
                  <th>Target</th>
                  <th>Scope</th>
                  <th>State</th>
                  <th>Expires</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {grants.map((g) => {
                  const gid = asString(g.id) ?? "";
                  const active = asBool(g.active) ?? false;
                  const gRequester = asString(g.requester_id) ?? "";
                  const gTarget = asString(g.target_id) ?? asString(g.agent_id) ?? "";
                  const gPurpose = asString(g.purpose) ?? "authentication";
                  const gMode = asString(g.mode) ?? "tmux";
                  const gProvider = asString(g.provider);
                  const gProject = asString(g.project_id);
                  const gScreen = asString(g.screen_id);
                  const gApp = asString(g.application_id);
                  const gDesktopFallback = asBool(g.desktop_fallback) === true;
                  const gReason = asString(g.reason);
                  const expiresAt = asNumber(g.expires_at) ?? 0;
                  const createdAt = asNumber(g.created_at) ?? 0;
                  const fixedDuration =
                    expiresAt > 0 && createdAt > 0 && expiresAt > createdAt
                      ? expiresAt - createdAt
                      : undefined;
                  const primaryScope = [gPurpose, gMode, gProvider].filter(Boolean).join(" · ");
                  const detailParts: string[] = [];
                  if (gProject) detailParts.push(`Project: ${resolveEntityLabel(gProject)}`);
                  if (gScreen) {
                    detailParts.push(
                      gApp ? `Screen: ${gScreen} (${gApp})` : `Screen: ${gScreen}`,
                    );
                  }
                  if (gDesktopFallback) detailParts.push("Desktop fallback");

                  return (
                    <tr key={gid}>
                      <td><strong>{resolveEntityLabel(gRequester)}</strong></td>
                      <td><strong>{resolveEntityLabel(gTarget)}</strong></td>
                      <td>
                        <div className="mono small">{primaryScope}</div>
                        {detailParts.length > 0 && (
                          <div className="small muted">{detailParts.join(" · ")}</div>
                        )}
                        {gReason && <div className="small muted">{gReason}</div>}
                      </td>
                      <td><StateBadge text={active ? "active" : "revoked"} /></td>
                      <td>
                        {expiresAt > 0 ? (
                          <div>
                            <EntityTimestamp seconds={expiresAt} />
                            {fixedDuration !== undefined && (
                              <div className="small muted">{formatFixedDuration(fixedDuration)}</div>
                            )}
                          </div>
                        ) : (
                          <span className="small muted">Until revoked</span>
                        )}
                      </td>
                      <td className="row">
                        {active && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() =>
                              openProtectedTerminal(
                                gPurpose === "sharing"
                                  ? {
                                      title: `Sharing · ${resolveEntityLabel(gTarget)}`,
                                      subtitle: `Grant ${gid}`,
                                      mode: gMode === "vnc" ? "vnc" : "pty",
                                      command: [
                                        "share",
                                        "open",
                                        gTarget,
                                        "--mode",
                                        gMode === "vnc" ? "vnc" : "tmux",
                                        "--grant",
                                        gid,
                                      ],
                                    }
                                  : {
                                      title: `Assistance · ${resolveEntityLabel(gTarget)}`,
                                      subtitle: `Grant ${gid} · 5-minute TTL`,
                                      mode: gMode === "vnc" ? "vnc" : "pty",
                                      command: ["assistance", "open", gid, "--ttl", "300"],
                                    },
                              )
                            }
                          >
                            Open
                          </button>
                        )}
                        {active && isFounder && (
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            disabled={!manualAvailable || writing}
                            onClick={() => void revokeGrant(gid, asNumber(g.revision))}
                          >
                            <Trash2 size={12} /> Revoke
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>

        {/* Advertised Screens */}
        <div className="card">
          <div className="card-title">Advertised displays &amp; terminals</div>
          {advertisedScreens.length === 0 ? (
            <div className="small muted">No displays advertised.</div>
          ) : (
            advertisedScreens.map((s) => (
              <div
                key={`${s.agentId}:${s.id}`}
                className="row-between"
                style={{ padding: "8px 0", borderBottom: "1px solid var(--border)" }}
              >
                <div>
                  <strong>{resolveEntityLabel(s.agentId)}</strong> · {s.name}
                  <span className="small muted">
                    {" "}
                    ({s.id}
                    {s.width && s.height ? ` · ${s.width}×${s.height}` : ""}
                    {!s.headless ? ` · ${s.scope}` : ""})
                  </span>
                </div>
                <StateBadge
                  text={
                    s.headless
                      ? "Headless (tmux)"
                      : s.scope === "desktop"
                        ? "VNC desktop"
                        : "VNC capable"
                  }
                />
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
};
