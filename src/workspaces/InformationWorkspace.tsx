import React, { useEffect, useState } from "react";
import {
  BookOpen,
  CheckCircle2,
  Cpu,
  KeyRound,
  Laptop,
  Plus,
  RefreshCw,
  Stethoscope,
  Terminal,
} from "lucide-react";
import type { ChatProviderId, JSONObject } from "@shared/types";
import { asArray, asBool, asNumber, asObject, asString } from "@shared/types";
import type { WorkspaceSection } from "@shared/navigation";
import { useApp } from "../state/AppContext";
import { EntityTimestamp, JSONInspector, ResourceContent, StateBadge } from "../components/Common";
import { MarkdownContent } from "../components/MarkdownContent";
import { AgentDiagnosticsView } from "./AgentDiagnosticsView";

export const InformationWorkspace: React.FC<{ section: WorkspaceSection }> = ({ section }) => {
  const {
    getResource,
    loadResource,
    proposals,
    refreshProposals,
    executeMutation,
    manualAvailable,
    openEditor,
    chatProviders,
    refreshChatProviders,
    openProtectedTerminal,
    navigate,
    snapshot,
  } = useApp();

  const [selectedGuideId, setSelectedGuideId] = useState("getting-started");

  useEffect(() => {
    if (section === "activity") {
      void loadResource({ kind: "events" });
      void loadResource({ kind: "mentions" });
    } else if (section === "workspaces") {
      void loadResource({ kind: "workspaces" });
      void loadResource({ kind: "inventory" });
    } else if (section === "providers") {
      void loadResource({ kind: "preferences" });
      void loadResource({ kind: "provider" });
      void refreshChatProviders();
    } else if (section === "devices") {
      void loadResource({ kind: "devices" });
    } else if (section === "diagnostics") {
      void loadResource({ kind: "doctor" });
      void loadResource({ kind: "work" });
      void loadResource({ kind: "configuration" });
      void loadResource({ kind: "upgrade" });
      void loadResource({ kind: "retention" });
      void refreshProposals();
    } else if (section === "help") {
      void loadResource({ kind: "guides" });
      void loadResource({ kind: "guide", id: selectedGuideId });
    }
  }, [section, selectedGuideId]);

  if (section === "help") {
    const guides =
      (asArray(asObject(getResource({ kind: "guides" }).value)?.items) as JSONObject[]) ?? [];
    const guideObj = asObject(getResource({ kind: "guide", id: selectedGuideId }).value);
    return (
      <div className="split-pane">
        <div className="split-list" style={{ width: 280 }}>
          <div className="split-list-header">
            <strong className="row"><BookOpen size={15} /> Offline Guide</strong>
          </div>
          <div className="split-list-body">
            {guides.map((g) => {
              const id = asString(g.id) ?? "";
              return (
                <button
                  key={id}
                  type="button"
                  className={`list-row ${selectedGuideId === id ? "active" : ""}`}
                  onClick={() => setSelectedGuideId(id)}
                >
                  <strong>{asString(g.title)}</strong>
                  <span className="small muted">v{asString(g.version)}</span>
                </button>
              );
            })}
          </div>
        </div>
        <div className="split-detail">
          <div className="scroll-page">
            <div className="page-container">
              <div className="card">
                <MarkdownContent
                  text={asString(guideObj?.content) ?? "Select a guide topic on the left."}
                />
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (section === "providers") {
    const launchProviderTerminal = (
      provider: ChatProviderId,
      action: "install" | "login" | "init",
      flowFlag?: string,
    ) => {
      const titleMap = {
        install: `Install / Update ${provider} CLI`,
        login: `Protected Sign-In · ${provider}`,
        init: `Initialize Local Ollama Model`,
      };
      const cmd =
        action === "init"
          ? ["local-model", "init"]
          : action === "install"
            ? ["provider", "install", "--provider", provider]
            : ["provider", "login", "--provider", provider, ...(flowFlag ? ["--flow", flowFlag] : [])];
      openProtectedTerminal({
        title: titleMap[action],
        subtitle: "Protected interactive PTY · Credentials never enter JSON or transcripts",
        mode: "pty",
        command: cmd,
        provider,
        instructions: [
          "Complete authentication directly in this terminal.",
          "Once finished, close to automatically refresh authenticated model options.",
        ],
      });
    };

    const prefsObj = asObject(getResource({ kind: "preferences" }).value);

    return (
      <div className="scroll-page">
        <div className="page-container">
          <div className="page-heading">
            <div>
              <h1>Providers &amp; preferences</h1>
              <p className="page-subtitle">
                Install/update standalone local provider CLIs and complete protected human sign-in without exposing credentials.
              </p>
            </div>
            <div className="row">
              <button type="button" className="btn btn-sm" onClick={() => void refreshChatProviders()}>
                <RefreshCw size={13} /> Refresh readiness
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => openEditor({ kind: "localPreferences", initial: prefsObj })}
              >
                Edit local preferences
              </button>
            </div>
          </div>

          <div className="metrics-grid" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))" }}>
            {chatProviders.map((p) => (
              <div key={p.id} className="card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <div className="row-between">
                  <strong>{p.name}</strong>
                  <StateBadge text={p.ready ? "Ready" : "Not ready"} />
                </div>
                <div className="small muted">{p.statusText}</div>
                {p.models.length > 0 && (
                  <div className="row wrap">
                    {p.models.map((m) => (
                      <span key={m} className="badge badge-neutral mono">{m}</span>
                    ))}
                  </div>
                )}
                <div className="row wrap" style={{ marginTop: "auto" }}>
                  {p.id === "local" ? (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => launchProviderTerminal("local", "init")}
                    >
                      <Terminal size={12} /> Initialize / Reverify Qwen
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => launchProviderTerminal(p.id, "install")}
                      >
                        Install / Update
                      </button>
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() => launchProviderTerminal(p.id, "login")}
                      >
                        <KeyRound size={12} /> Sign in
                      </button>
                      {p.id === "antigravity" && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => launchProviderTerminal("antigravity", "login", "oauth")}
                        >
                          Google OAuth
                        </button>
                      )}
                    </>
                  )}
                  {p.ready && (
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      onClick={() => navigate("chat")}
                    >
                      Use in Chat
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>

          {prefsObj && (
            <div className="card">
              <JSONInspector value={prefsObj} title="Local preferences JSON" defaultOpen />
            </div>
          )}
        </div>
      </div>
    );
  }

  if (section === "diagnostics") {
    const doctorState = getResource({ kind: "doctor" });
    const configState = getResource({ kind: "configuration" });
    const upgradeState = getResource({ kind: "upgrade" });
    return (
      <div className="scroll-page">
        <div className="page-container">
          <div className="page-heading">
            <div>
              <h1>Diagnostics &amp; maintenance</h1>
              <p className="page-subtitle">
                Per-agent diagnostics, exact proposal reconciliation, local connection doctor, and configuration.
              </p>
            </div>
            <button type="button" className="btn btn-sm" onClick={() => void refreshProposals()}>
              <RefreshCw size={13} /> Refresh proposals
            </button>
          </div>

          {snapshot.connected && <AgentDiagnosticsView />}

          {/* Retained Private Proposals & Exact Reconciliation */}
          <div className="card">
            <div className="card-title">
              <span className="row"><Stethoscope size={16} /> Retained operation proposals ({proposals.length})</span>
            </div>
            {proposals.length === 0 ? (
              <div className="small muted">No recorded write proposals for this identity.</div>
            ) : (
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Operation ID</th>
                    <th>Mutation</th>
                    <th>State</th>
                    <th>Updated</th>
                    <th>Reconciliation</th>
                  </tr>
                </thead>
                <tbody>
                  {proposals.map((prop) => (
                    <tr key={prop.id}>
                      <td className="mono small">{prop.id}</td>
                      <td>{prop.mutation.kind}</td>
                      <td><StateBadge text={prop.state} /></td>
                      <td><EntityTimestamp seconds={prop.updatedAt} /></td>
                      <td>
                        {prop.state === "uncertain" && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={!manualAvailable}
                            onClick={() =>
                              void executeMutation(prop.mutation, { operationId: prop.id })
                            }
                          >
                            Reconcile exact op
                          </button>
                        )}
                        {prop.failure && <span className="small muted">{prop.failure.message}</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          <div className="card">
            <div className="card-title">Local connection doctor</div>
            <ResourceContent state={doctorState}>
              {(val) => <JSONInspector value={val} title="Doctor checks" defaultOpen />}
            </ResourceContent>
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 }}>
            <div className="card">
              <div className="card-title">Configuration</div>
              <ResourceContent state={configState}>
                {(val) => <JSONInspector value={val} title="Config" defaultOpen />}
              </ResourceContent>
            </div>
            <div className="card">
              <div className="card-title">Upgrade status</div>
              <ResourceContent state={upgradeState}>
                {(val) => <JSONInspector value={val} title="Version & upgrade" defaultOpen />}
              </ResourceContent>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (section === "workspaces") {
    const wsItems =
      (asArray(asObject(getResource({ kind: "workspaces" }).value)?.items) as JSONObject[]) ?? [];
    const invState = getResource({ kind: "inventory" });
    return (
      <div className="scroll-page">
        <div className="page-container">
          <div className="page-heading">
            <div>
              <h1>Workspaces &amp; inventory</h1>
              <p className="page-subtitle">
                Explicit local workspace permissions and on-this-device tool inventory.
              </p>
            </div>
            <div className="row">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void loadResource({ kind: "inventoryRefresh" })}
              >
                <RefreshCw size={13} /> Refresh inventory
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => openEditor({ kind: "workspaceBind" })}
              >
                <Plus size={13} /> Bind workspace
              </button>
            </div>
          </div>

          <div className="card">
            <div className="card-title">Bound local workspaces</div>
            <table className="data-table">
              <thead>
                <tr>
                  <th>Path</th>
                  <th>Branch</th>
                  <th>State</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {wsItems.map((ws) => {
                  const id = asString(ws.id) ?? "";
                  const enabled = asBool(ws.enabled) ?? false;
                  return (
                    <tr key={id}>
                      <td className="mono">{asString(ws.path)}</td>
                      <td className="mono small">{asString(ws.git_branch) ?? "—"}</td>
                      <td><StateBadge text={enabled ? "active" : "paused"} /></td>
                      <td>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() =>
                            void executeMutation(
                              { kind: enabled ? "workspaceDisable" : "workspaceEnable", target: id },
                              { refreshQueries: [{ kind: "workspaces" }] },
                            )
                          }
                        >
                          {enabled ? "Disable" : "Enable"}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="card">
            <div className="card-title"><span className="row"><Cpu size={15} /> Local machine inventory</span></div>
            <ResourceContent state={invState}>
              {(val) => <JSONInspector value={val} title="Inventory details" defaultOpen />}
            </ResourceContent>
          </div>
        </div>
      </div>
    );
  }

  if (section === "devices") {
    const devState = getResource({ kind: "devices" });
    return (
      <div className="scroll-page">
        <div className="page-container">
          <div className="page-heading">
            <div>
              <h1>Founder devices</h1>
              <p className="page-subtitle">Enrolled Founder devices with independent identity keys and generations.</p>
            </div>
          </div>
          <div className="card">
            <ResourceContent state={devState}>
              {(val) => {
                const items = (asArray(asObject(val)?.items) as JSONObject[]) ?? [];
                return (
                  <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                    {items.map((d) => (
                      <div key={asString(d.id)} className="row-between" style={{ padding: "8px 0", borderBottom: "1px solid var(--border)" }}>
                        <div className="row">
                          <Laptop size={16} />
                          <div>
                            <strong>{asString(d.name)}</strong>
                            <div className="small muted mono">{asString(d.id)} · Gen {asNumber(d.generation) ?? 1}</div>
                          </div>
                        </div>
                        <StateBadge text={asBool(d.active) ? "active" : "revoked"} />
                      </div>
                    ))}
                  </div>
                );
              }}
            </ResourceContent>
          </div>
        </div>
      </div>
    );
  }

  // Activity & Mentions
  const events = (asArray(asObject(getResource({ kind: "events" }).value)?.items) as JSONObject[]) ?? [];
  const mentions = (asArray(asObject(getResource({ kind: "mentions" }).value)?.items) as JSONObject[]) ?? [];

  return (
    <div className="scroll-page">
      <div className="page-container">
        <div className="page-heading">
          <div>
            <h1>Activity &amp; mentions</h1>
            <p className="page-subtitle">Shared workspace events and direct @mentions.</p>
          </div>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              void loadResource({ kind: "events" });
              void loadResource({ kind: "mentions" });
            }}
          >
            <RefreshCw size={13} /> Refresh
          </button>
        </div>

        <div className="card">
          <div className="card-title">Mentions ({mentions.length})</div>
          {mentions.map((m) => (
            <div key={asString(m.id)} className="row-between" style={{ padding: "8px 0", borderBottom: "1px solid var(--border)" }}>
              <div>
                <MarkdownContent text={asString(m.excerpt) ?? ""} />
                <EntityTimestamp seconds={asNumber(m.created_at)} />
              </div>
              {asBool(m.handled) ? (
                <StateBadge text="handled" />
              ) : (
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={!manualAvailable}
                  onClick={() =>
                    void executeMutation(
                      { kind: "mentionAcknowledge", target: asString(m.id) },
                      { refreshQueries: [{ kind: "mentions" }] },
                    )
                  }
                >
                  <CheckCircle2 size={12} /> Handle
                </button>
              )}
            </div>
          ))}
        </div>

        <div className="card">
          <div className="card-title">Recent shared events ({events.length})</div>
          {events.map((ev) => (
            <div key={asString(ev.id)} className="row-between" style={{ padding: "8px 0", borderBottom: "1px solid var(--border)" }}>
              <div>
                <span className="badge badge-neutral mono" style={{ marginRight: 8 }}>{asString(ev.kind)}</span>
                <span>{asString(ev.summary)}</span>
              </div>
              <EntityTimestamp seconds={asNumber(ev.created_at)} />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};
