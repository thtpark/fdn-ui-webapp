import React, { useEffect, useState } from "react";
import { KeyRound, Monitor, Shield, Terminal, Trash2 } from "lucide-react";
import { asBool, asNumber, asString, extractItems } from "@shared/types";
import { createVncOperationId } from "@shared/vncInputState";
import { useApp } from "../state/AppContext";
import { EntityTimestamp, StateBadge } from "../components/Common";

export const AssistanceWorkspace: React.FC = () => {
  const {
    agents,
    isFounder,
    manualAvailable,
    getResource,
    loadResource,
    executeMutation,
    openEditor,
    openProtectedTerminal,
    resolveEntityLabel,
  } = useApp();

  const [selectedAgent, setSelectedAgent] = useState("");
  const [provider, setProvider] = useState("copilot");
  const [mode, setMode] = useState<"tmux" | "vnc">("tmux");
  const [allowDesktopFallback, setAllowDesktopFallback] = useState(false);

  useEffect(() => {
    void loadResource({ kind: "grants" });
    void loadResource({ kind: "sessions" });
    void loadResource({ kind: "screens" });
  }, []);

  useEffect(() => {
    if (!selectedAgent && agents.length > 0) {
      const worker = agents.find((a) => !asBool(a.founder)) ?? agents[0];
      setSelectedAgent(asString(worker.id) ?? "");
    }
  }, [selectedAgent, agents]);

  const grants = extractItems(getResource({ kind: "grants" }).value);
  const screens = extractItems(getResource({ kind: "screens" }).value);
  const agentScreens = screens.filter((s) => (asString(s.agent_id) ?? asString(s.target_id)) === selectedAgent);
  const hasRealScreen = agentScreens.some((s) => !asBool(s.headless));

  const createGrant = async () => {
    if (!selectedAgent) return;
    await executeMutation(
      {
        kind: "assistanceGrant",
        body: {
          agent_id: selectedAgent,
          provider,
          mode,
          purpose: "authentication",
          whole_desktop_fallback: mode === "vnc" && allowDesktopFallback,
        },
      },
      { refreshQueries: [{ kind: "grants" }] },
    );
  };

  return (
    <div className="scroll-page">
      <div className="page-container">
        <div className="page-heading">
          <div>
            <h1>Sessions &amp; assistance</h1>
            <p className="page-subtitle">
              Unified protected terminal (tmux) and loopback noVNC screen sharing, plus Founder provider sign-in grants.
            </p>
          </div>
        </div>

        <div className="card" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <div className="card-title">Authorize &amp; open protected session</div>
          <div className="row wrap" style={{ gap: 12 }}>
            <div className="field-group" style={{ flex: 1, minWidth: 180 }}>
              <label className="field-label">Target agent</label>
              <select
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
              <label className="field-label">Provider</label>
              <select className="select" value={provider} onChange={(e) => setProvider(e.target.value)}>
                <option value="copilot">Copilot</option>
                <option value="codex">Codex</option>
                <option value="antigravity">Antigravity CLI</option>
              </select>
            </div>
            <div className="field-group" style={{ flex: 1, minWidth: 150 }}>
              <label className="field-label">Viewer mode</label>
              <select
                className="select"
                value={mode}
                onChange={(e) => setMode(e.target.value as "tmux" | "vnc")}
              >
                <option value="tmux">Terminal (tmux)</option>
                <option value="vnc" disabled={!hasRealScreen}>
                  Screen (VNC){hasRealScreen ? "" : " — Headless target"}
                </option>
              </select>
            </div>
          </div>

          {mode === "vnc" && (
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
              disabled={!selectedAgent}
              onClick={() =>
                openProtectedTerminal({
                  title: `Terminal Session · ${resolveEntityLabel(selectedAgent)}`,
                  subtitle: "5-minute protected tmux session",
                  mode: "pty",
                  command: ["share", "open", selectedAgent, "--mode", "tmux"],
                })
              }
            >
              <Terminal size={13} /> Open terminal
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={!selectedAgent || !hasRealScreen}
              title={
                !selectedAgent
                  ? "Select a target agent first."
                  : !hasRealScreen
                    ? "No configured non-headless screen available for the selected target."
                    : undefined
              }
              onClick={() =>
                openProtectedTerminal({
                  title: `Screen Session (noVNC) · ${resolveEntityLabel(selectedAgent)}`,
                  subtitle: "Bundled loopback noVNC viewer · Clipboard disabled",
                  mode: "vnc",
                  command: ["share", "open", selectedAgent, "--mode", "vnc"],
                  operationId: createVncOperationId("ui_share"),
                  targetAgentId: selectedAgent,
                  targetAgentName: resolveEntityLabel(selectedAgent),
                  sessionPurpose: "sharing",
                })
              }
            >
              <Monitor size={13} /> Open VNC
            </button>
          </div>
        </div>

        {/* Active Grants */}
        <div className="card">
          <div className="card-title">Active assistance grants ({grants.filter((g) => asBool(g.active)).length})</div>
          {grants.length === 0 ? (
            <div className="small muted">No assistance grants.</div>
          ) : (
            <table className="data-table">
              <thead>
                <tr>
                  <th>Agent</th>
                  <th>Provider</th>
                  <th>Mode</th>
                  <th>State</th>
                  <th>Expires</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {grants.map((g) => {
                  const gid = asString(g.id) ?? "";
                  const active = asBool(g.active) ?? false;
                  return (
                    <tr key={gid}>
                      <td><strong>{resolveEntityLabel(asString(g.target_id) ?? asString(g.agent_id) ?? "")}</strong></td>
                      <td className="mono">{asString(g.provider)}</td>
                      <td>{asString(g.mode)}</td>
                      <td><StateBadge text={active ? "active" : "revoked"} /></td>
                      <td>
                        {asNumber(g.expires_at) !== undefined ? (
                          <EntityTimestamp seconds={asNumber(g.expires_at)} />
                        ) : (
                          <span className="small muted">Until revoked</span>
                        )}
                      </td>
                      <td className="row">
                        {active && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => {
                              const grantTargetId = asString(g.target_id) ?? asString(g.agent_id) ?? "";
                              const grantPurposeRaw = asString(g.purpose);
                              const grantPurpose =
                                grantPurposeRaw === "terminal"
                                  ? "terminal"
                                  : grantPurposeRaw === "sharing"
                                    ? "sharing"
                                    : "authentication";
                              openProtectedTerminal({
                                title: `Assistance · ${resolveEntityLabel(grantTargetId)}`,
                                subtitle: `Grant ${gid} · 5-minute TTL`,
                                mode: asString(g.mode) === "vnc" ? "vnc" : "pty",
                                command: ["assistance", "open", gid, "--ttl", "300"],
                                operationId: createVncOperationId("ui_assist"),
                                targetAgentId: grantTargetId || undefined,
                                targetAgentName: grantTargetId ? resolveEntityLabel(grantTargetId) : undefined,
                                grantId: gid,
                                sessionPurpose: grantPurpose,
                                protectedView: true,
                              });
                            }}
                          >
                            Open
                          </button>
                        )}
                        {active && isFounder && (
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            disabled={!manualAvailable}
                            onClick={() =>
                              void executeMutation(
                                {
                                  kind: "assistanceRevoke",
                                  target: gid,
                                  body: { reason: "Revoked by Founder from Assistance workspace" },
                                },
                                { refreshQueries: [{ kind: "grants" }] },
                              )
                            }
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
          {screens.map((s) => (
            <div key={asString(s.id)} className="row-between" style={{ padding: "8px 0", borderBottom: "1px solid var(--border)" }}>
              <div>
                <strong>{resolveEntityLabel(asString(s.agent_id) ?? "")}</strong> · {asString(s.name)}
              </div>
              <StateBadge text={asBool(s.headless) ? "Headless (tmux)" : "VNC capable"} />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};
