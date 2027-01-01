import React, { useEffect, useState } from "react";
import {
  AlertTriangle,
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
import type { ChatProviderId } from "@shared/types";
import { asBool, asNumber, asObject, asString, extractItems } from "@shared/types";
import { extractMentionInfo } from "@shared/mentions";
import type { WorkspaceSection } from "@shared/navigation";
import { snapshotBindingKey, useApp } from "../state/AppContext";
import { useMentionAcknowledge } from "../state/useMentionAcknowledge";
import { EntityTimestamp, JSONInspector, ResourceContent, StateBadge } from "../components/Common";
import { MarkdownContent } from "../components/MarkdownContent";
import { AgentDiagnosticsView } from "./AgentDiagnosticsView";
import { VersionHistory } from "../components/VersionHistory";

export const InformationWorkspace: React.FC<{ section: WorkspaceSection }> = ({ section }) => {
  const {
    getResource,
    loadResource,
    proposals,
    refreshProposals,
    executeMutation,
    canWrite,
    writing,
    openEditor,
    chatProviders,
    refreshChatProviders,
    openProtectedTerminal,
    navigate,
    snapshot,
  } = useApp();

  const [selectedGuideId, setSelectedGuideId] = useState("");
  const { handlingKey, mentionError, clearMentionError, acknowledgeMention } = useMentionAcknowledge({
    extraRefreshQueries: () => [{ kind: "events" }],
  });
  const bindingKey = snapshotBindingKey(snapshot);

  const guidesList = extractItems(getResource({ kind: "guides" }).value);
  const resolvedGuideId =
    selectedGuideId && guidesList.some((g) => (asString(g.id) ?? asString(g.path)) === selectedGuideId)
      ? selectedGuideId
      : (() => {
          const preferred = ["README.md", "AGENTS.md", "getting-started"];
          for (const candidate of preferred) {
            const match = guidesList.find((g) => (asString(g.id) ?? asString(g.path)) === candidate);
            if (match) return asString(match.id) ?? asString(match.path) ?? "";
          }
          return asString(guidesList[0]?.id) ?? asString(guidesList[0]?.path) ?? "";
        })();

  useEffect(() => {
    if (section === "activity") {
      if (snapshot.connected) {
        void loadResource({ kind: "events" });
        void loadResource({ kind: "mentions" });
      }
    } else if (section === "workspaces") {
      if (snapshot.connected) {
        void loadResource({ kind: "workspaces" });
        void loadResource({ kind: "inventory" });
      }
    } else if (section === "providers") {
      if (snapshot.connected) {
        void loadResource({ kind: "preferences" });
        void refreshChatProviders();
      }
    } else if (section === "devices") {
      if (snapshot.connected) {
        void loadResource({ kind: "devices" });
      }
    } else if (section === "diagnostics") {
      void loadResource({ kind: "doctor" });
      if (snapshot.connected) {
        void loadResource({ kind: "work" });
        void loadResource({ kind: "configuration" });
        void loadResource({ kind: "retention" });
        void refreshProposals();
      }
    } else if (section === "help") {
      void loadResource({ kind: "guides" });
    }
  }, [section, snapshot.connected, bindingKey, loadResource, refreshProposals, refreshChatProviders]);

  useEffect(() => {
    if (section === "help" && resolvedGuideId) {
      void loadResource({ kind: "guide", id: resolvedGuideId });
    }
  }, [section, resolvedGuideId]);

  if (section === "help") {
    const guides = guidesList;
    const activeGuideId = resolvedGuideId;
    const guideObj = activeGuideId
      ? asObject(getResource({ kind: "guide", id: activeGuideId }).value)
      : undefined;
    return (
      <div className="split-pane">
        <div className="split-list" style={{ width: 280 }}>
          <div className="split-list-header">
            <strong className="row"><BookOpen size={15} /> Offline Guide</strong>
          </div>
          <div className="split-list-body">
            {guides.map((g) => {
              const id = asString(g.id) ?? asString(g.path) ?? "";
              const title = asString(g.title) ?? asString(g.path) ?? id;
              return (
                <button
                  key={id}
                  type="button"
                  className={`list-row ${activeGuideId === id ? "active" : ""}`}
                  onClick={() => {
                    setSelectedGuideId(id);
                    void loadResource({ kind: "guide", id });
                  }}
                >
                  <strong>{title}</strong>
                  {asString(g.version) && <span className="small muted">v{asString(g.version)}</span>}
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
                  <StateBadge
                    text={
                      p.ready && p.chatSupported !== false
                        ? "Ready"
                        : p.authenticated && p.chatSupported === false
                          ? "Chat unsupported"
                          : "Not ready"
                    }
                  />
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
                  {p.ready && p.chatSupported !== false && (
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
    const retentionState = getResource({ kind: "retention" });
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

          {snapshot.connected && (
            <VersionHistory key={`history-${bindingKey ?? "connected"}`} loadResource={loadResource} />
          )}
          {snapshot.connected && <AgentDiagnosticsView key={bindingKey ?? "connected"} />}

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
                            disabled={!canWrite}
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
              <div className="card-title">Version &amp; retention</div>
              {snapshot.version && (
                <div style={{ marginBottom: 12 }}>
                  <JSONInspector value={snapshot.version} title="Installed CLI version" defaultOpen />
                </div>
              )}
              <ResourceContent state={retentionState}>
                {(val) => <JSONInspector value={val} title="Retention status" defaultOpen />}
              </ResourceContent>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (section === "workspaces") {
    const wsItems = extractItems(getResource({ kind: "workspaces" }).value);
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
                disabled={writing}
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
                  const id = asString(ws.id) ?? asString(ws.ref) ?? "";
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
                          disabled={!canWrite}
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
                const items = extractItems(val);
                return (
                  <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                    {items.map((d) => {
                      const did = asString(d.device_id) ?? asString(d.id) ?? asString(d.agent_id) ?? "";
                      const dname = asString(d.device_name) ?? asString(d.name) ?? did;
                      const isActive = asBool(d.active) ?? asString(d.state) === "active";
                      return (
                      <div key={`${did}-${asNumber(d.generation) ?? 1}`} className="row-between" style={{ padding: "8px 0", borderBottom: "1px solid var(--border)" }}>
                        <div className="row">
                          <Laptop size={16} />
                          <div>
                            <strong>{dname}</strong>
                            <div className="small muted mono">{did} · Gen {asNumber(d.generation) ?? 1}</div>
                          </div>
                        </div>
                        <StateBadge text={isActive ? "active" : "revoked"} />
                      </div>
                    );})}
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
  const events = extractItems(getResource({ kind: "events" }).value);
  const mentions = extractItems(getResource({ kind: "mentions" }).value);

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
              clearMentionError();
              void loadResource({ kind: "events" });
              void loadResource({ kind: "mentions" });
            }}
          >
            <RefreshCw size={13} /> Refresh
          </button>
        </div>

        <div className="card">
          <div className="card-title">Mentions ({mentions.length})</div>
          {mentionError && (
            <div className="error-notice" role="alert" style={{ marginBottom: 10 }}>
              <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
              <span style={{ flex: 1 }}>{mentionError}</span>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                aria-label="Dismiss mention error"
                onClick={clearMentionError}
              >
                Dismiss
              </button>
            </div>
          )}
          {mentions.length === 0 ? (
            <div className="small muted">No pending mentions.</div>
          ) : (
            mentions.map((m, idx) => {
              const info = extractMentionInfo(m);
              const mid = info.entryId;
              const handled = info.handled;
              const taskId = info.taskId;
              const createdAt = asNumber(m.created_at);
              const generation = info.generation;
              const mentionKey = `${mid || `mention_${idx}`}:${generation ?? 0}`;
              const excerpt =
                asString(m.excerpt) ?? `Mention in ${taskId ? `@${taskId}` : mid}`;
              return (
              <div key={mentionKey} className="row-between" style={{ padding: "8px 0", borderBottom: "1px solid var(--border)" }}>
                <div>
                  <MarkdownContent text={excerpt} />
                  <div className="row small muted" style={{ gap: 8, marginTop: 2 }}>
                    {createdAt !== undefined && <EntityTimestamp seconds={createdAt} />}
                    {generation !== undefined && <span>Gen {generation}</span>}
                    {mid && <span className="mono">{mid}</span>}
                  </div>
                </div>
                {handled ? (
                  <StateBadge text={info.state ?? "handled"} />
                ) : (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={!canWrite || !info.canHandle || handlingKey !== null}
                    onClick={() => void acknowledgeMention(m)}
                  >
                    <CheckCircle2 size={12} /> {handlingKey === mentionKey ? "Handling..." : "Handle"}
                  </button>
                )}
              </div>
            );})
          )}
        </div>

        <div className="card">
          <div className="card-title">Recent shared events ({events.length})</div>
          {events.map((ev, idx) => {
            const seq = asNumber(ev.sequence);
            const key = asString(ev.id) ?? (seq !== undefined ? `seq-${seq}` : `ev-${idx}`);
            const kind = asString(ev.kind) ?? asString(ev.topic) ?? "event";
            const sourceId = asString(ev.source_id) ?? asString(ev.entity_id);
            const summary = asString(ev.summary);
            return (
            <div key={key} className="row-between" style={{ padding: "8px 0", borderBottom: "1px solid var(--border)", gap: 12 }}>
              <div className="row wrap" style={{ gap: 8 }}>
                {seq !== undefined && <span className="small muted mono">#{seq}</span>}
                <span className="badge badge-neutral mono">{kind}</span>
                {summary ? (
                  <span>{summary}</span>
                ) : sourceId ? (
                  <MarkdownContent text={`@${sourceId}`} />
                ) : (
                  <span className="muted">Workspace update</span>
                )}
              </div>
              <EntityTimestamp seconds={asNumber(ev.created_at)} />
            </div>
          );})}
        </div>
      </div>
    </div>
  );
};
