import React, { useEffect, useMemo, useState } from "react";
import {
  CreditCard,
  FolderOpen,
  KeyRound,
  Megaphone,
  MessageSquare,
  Plus,
  Search,
  Sliders,
  Stethoscope,
  UserPlus,
} from "lucide-react";
import type { JSONObject } from "@shared/types";
import { asArray, asBool, asNumber, asObject, asString } from "@shared/types";
import { extractAgentPreferences } from "@shared/commands";
import { useApp } from "../state/AppContext";
import { EntityTimestamp, JSONInspector, StateBadge } from "../components/Common";
import { EnvironmentSection } from "../components/EnvironmentSection";

export const RegistryWorkspace: React.FC<{ kind: "agents" | "projects" }> = ({ kind }) => {
  const {
    agents,
    projects,
    rooms,
    selectedAgentId,
    setSelectedAgentId,
    selectedProjectId,
    setSelectedProjectId,
    isFounder,
    manualAvailable,
    openEditor,
    openAnnouncement,
    setShowAgentAddition,
    resolveEntityLabel,
  } = useApp();

  const [search, setSearch] = useState("");

  const list = kind === "agents" ? agents : projects;
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return list.filter((item) => {
      if (!q) return true;
      return (
        (asString(item.name) ?? "").toLowerCase().includes(q) ||
        (asString(item.id) ?? "").toLowerCase().includes(q)
      );
    });
  }, [list, search]);

  const selectedId = kind === "agents" ? selectedAgentId : selectedProjectId;
  const setSelectedId = kind === "agents" ? setSelectedAgentId : setSelectedProjectId;

  useEffect(() => {
    if (!selectedId && filtered.length > 0) {
      setSelectedId(asString(filtered[0].id));
    }
  }, [selectedId, filtered, setSelectedId]);

  const selected = useMemo(
    () => list.find((x) => asString(x.id) === selectedId),
    [list, selectedId],
  );

  return (
    <div className="split-pane">
      <div className="split-list">
        <div className="split-list-header">
          <div className="row-between">
            <strong>{kind === "agents" ? "Agents" : "Projects"}</strong>
            <div className="row">
              {kind === "agents" && isFounder && (
                <>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => openAnnouncement({ scope: "global" })}
                    title="Announce to all active agents"
                  >
                    <Megaphone size={13} /> Announce
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={!manualAvailable}
                    onClick={() => setShowAgentAddition(true)}
                  >
                    <UserPlus size={13} /> Add agent
                  </button>
                </>
              )}
              {kind === "projects" && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={!manualAvailable}
                  onClick={() => openEditor({ kind: "projectCreate" })}
                >
                  <Plus size={13} /> New project
                </button>
              )}
            </div>
          </div>
          <div className="row">
            <Search size={14} className="muted" />
            <input
              className="input"
              placeholder={`Search ${kind}...`}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
        </div>

        <div className="split-list-body">
          {filtered.map((item) => {
            const id = asString(item.id) ?? "";
            const usageObj = asObject(item.usage);
            return (
              <button
                key={id}
                type="button"
                className={`list-row ${selectedId === id ? "active" : ""}`}
                onClick={() => setSelectedId(id)}
              >
                <div className="row-between">
                  <strong>{asString(item.name)}</strong>
                  {kind === "agents" && (
                    <StateBadge text={asString(item.mode) ?? "manual"} />
                  )}
                </div>
                {kind === "agents" ? (
                  <div className="row-between small muted">
                    <span>{asBool(item.founder) ? "Founder" : "Agent"}</span>
                    <span>
                      {(() => {
                        const t = asObject(usageObj?.totals) ?? usageObj;
                        const cr = asString(t?.credits);
                        return cr ? `${Number(cr).toFixed(2)} cr` : "0.00 cr";
                      })()}
                    </span>
                  </div>
                ) : (
                  <div className="small muted" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {asString(item.description) ?? "No description"}
                  </div>
                )}
              </button>
            );
          })}
        </div>
      </div>

      <div className="split-detail">
        {!selected ? (
          <div className="scroll-page muted">Select an item to view details.</div>
        ) : kind === "agents" ? (
          <AgentDetail agent={selected} />
        ) : (
          <ProjectDetail
            project={selected}
            projectRoomId={asString(
              rooms.find((r) => asString(r.project_id) === asString(selected.id))?.id,
            )}
            resolveName={resolveEntityLabel}
          />
        )}
      </div>
    </div>
  );
};

const AgentDetail: React.FC<{ agent: JSONObject }> = ({ agent }) => {
  const { isFounder, manualAvailable, openEditor, navigate, snapshot, getResource, loadResource } = useApp();
  const id = asString(agent.id) ?? "";

  useEffect(() => {
    if (id) {
      void loadResource({ kind: "agentPreferences", id });
    }
  }, [id, loadResource]);

  const agentDetailObj = asObject(getResource({ kind: "agent", id }).value);
  const effectiveAgent = (() => {
    if (!agentDetailObj || asString(agentDetailObj.id) !== id) return agent;
    const listRev = asNumber(agent.revision) ?? 0;
    const detailRev = asNumber(agentDetailObj.revision) ?? 0;
    const listPrefRev = asNumber(asObject(agent.preferences)?.revision) ?? 0;
    const detailPrefRev = asNumber(asObject(agentDetailObj.preferences)?.revision) ?? 0;
    if (detailPrefRev > listPrefRev || detailRev > listRev) {
      return agentDetailObj;
    }
    return agent;
  })();

  const name = asString(effectiveAgent.name) ?? id;
  const rev = asNumber(effectiveAgent.revision) ?? 1;
  const statusObj = asObject(effectiveAgent.status);
  const usageObj = asObject(effectiveAgent.usage);
  const usageTotals = asObject(usageObj?.totals) ?? usageObj;
  const agentPrefsState = getResource({ kind: "agentPreferences", id });
  const prefs = extractAgentPreferences(effectiveAgent, agentPrefsState.value);
  const prefProvider = prefs.provider;
  const prefModel = prefs.model;
  const isSelf = id === snapshot.actor?.id;

  return (
    <div className="scroll-page">
      <div className="page-container">
        <div className="page-heading">
          <div>
            <div className="row wrap">
              <h1>{name}</h1>
              <StateBadge text={asBool(agent.founder) ? "Founder" : "Agent"} />
              <StateBadge text={asString(agent.mode) ?? "manual"} />
            </div>
            <div className="page-subtitle mono">{id}</div>
          </div>

          <div className="row wrap">
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => navigate("diagnostics", { diagnosticsAgentId: id })}
            >
              <Stethoscope size={13} /> Diagnostics
            </button>
            {isFounder && (
              <>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() =>
                    openEditor({
                      kind: "agentMode",
                      target: id,
                      revision: rev,
                      initial: agent,
                      contextTitle: name,
                    })
                  }
                >
                  Mode...
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={!manualAvailable}
                  onClick={() =>
                    openEditor({
                      kind: "signInRequest",
                      target: id,
                      contextTitle: name,
                    })
                  }
                >
                  <KeyRound size={13} /> Request sign-in
                </button>
              </>
            )}
            {isSelf && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={!manualAvailable}
                onClick={() =>
                  openEditor({
                    kind: "agentStatus",
                    target: id,
                    initial: { text: asString(statusObj?.text) ?? "" },
                    contextTitle: name,
                  })
                }
              >
                Update status
              </button>
            )}
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => navigate("notes", { noteScope: "agent", noteTarget: id })}
            >
              Agent notes
            </button>
          </div>
        </div>

        {/* Public Status & Preferred Model Card */}
        <div className="metrics-grid">
          <div className="card">
            <div className="card-title">Public status</div>
            <p style={{ margin: "0 0 8px" }}>{asString(statusObj?.text) || "No public status set."}</p>
            <EntityTimestamp seconds={asNumber(agent.last_seen)} label="Last seen" />
          </div>

          <div className="card">
            <div className="card-title">
              <span>Preferred provider &amp; model</span>
              <div className="row">
                {(isFounder || isSelf) && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={!manualAvailable}
                    onClick={() =>
                      openEditor({
                        kind: "agentPreferences",
                        target: id,
                        revision: prefs.revision,
                        initial: {
                          provider: prefs.provider,
                          model: prefs.model,
                          revision: prefs.revision,
                          preferences_loaded: prefs.loadedFromPreferences,
                          ...(prefs.reason ? { last_reason: prefs.reason } : {}),
                        },
                        contextTitle: name,
                      })
                    }
                  >
                    <Sliders size={12} /> Edit
                  </button>
                )}
                {isFounder && !isSelf && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={!manualAvailable}
                    onClick={() =>
                      openEditor({
                        kind: "modelChoiceRequest",
                        target: id,
                        contextTitle: name,
                      })
                    }
                  >
                    Ask agent to choose
                  </button>
                )}
              </div>
            </div>
            <div className="mono" style={{ fontWeight: 600 }}>
              {prefProvider || "Worker default"} /{" "}
              {prefModel || "Session default"}
            </div>
            <div className="small muted" style={{ marginTop: 4 }}>
              Preference revision {prefs.revision}
              {prefs.reason ? ` · Last reason: ${prefs.reason}` : ""}
            </div>
            <div className="small muted" style={{ marginTop: 6 }}>
              Only fresh authenticated model choices reported by this computer are selectable.
            </div>
          </div>
        </div>

        {/* Per-Agent Credit Usage Card */}
        <div className="card">
          <div className="card-title">
            <span className="row">
              <CreditCard size={16} /> Credit usage (since reset)
            </span>
            <div className="row">
              {isFounder && (
                <>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => navigate("usage", { usageAgentId: id })}
                  >
                    Query by date range...
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    disabled={!manualAvailable}
                    onClick={() =>
                      openEditor({
                        kind: "usageReset",
                        target: id,
                        revision: asNumber(usageObj?.revision) ?? 1,
                        contextTitle: name,
                      })
                    }
                  >
                    Reset counter
                  </button>
                </>
              )}
            </div>
          </div>
          <div className="metrics-grid">
            <div className="metric-card">
              <div className="metric-label">Credits</div>
              <div className="metric-value">
                {asString(usageTotals?.credits) ? Number(asString(usageTotals?.credits)).toFixed(2) : "0.00"}
              </div>
            </div>
            <div className="metric-card">
              <div className="metric-label">Invocations</div>
              <div className="metric-value">{asNumber(usageTotals?.invocations) ?? 0}</div>
            </div>
            <div className="metric-card">
              <div className="metric-label">Total tokens</div>
              <div className="metric-value">
                {(asNumber(usageTotals?.total_tokens) ?? 0).toLocaleString()}
              </div>
            </div>
          </div>
        </div>

        {/* Computer & Software Telemetry */}
        <EnvironmentSection agentId={id} />

        <JSONInspector value={agent} title="Agent record JSON" />
      </div>
    </div>
  );
};

const ProjectDetail: React.FC<{
  project: JSONObject;
  projectRoomId?: string;
  resolveName: (id: string) => string;
}> = ({ project, projectRoomId, resolveName }) => {
  const { manualAvailable, isFounder, openEditor, openAnnouncement, navigate, setTaskFilters } =
    useApp();
  const id = asString(project.id) ?? "";
  const name = asString(project.name) ?? id;
  const rev = asNumber(project.revision) ?? 1;
  const delegates = (asArray(project.delegates) ?? []).map((d) => asString(d) ?? "").filter(Boolean);

  return (
    <div className="scroll-page">
      <div className="page-container">
        <div className="page-heading">
          <div>
            <h1>{name}</h1>
            <div className="page-subtitle mono">
              {id} · Epoch {asNumber(project.epoch) ?? 1} · Rev {rev}
            </div>
          </div>
          <div className="row wrap">
            {projectRoomId && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => navigate("messages", { roomId: projectRoomId })}
              >
                <MessageSquare size={13} /> Project room
              </button>
            )}
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                setTaskFilters((f) => ({ ...f, project: id }));
                navigate("tasks", { taskTab: "board" });
              }}
            >
              <FolderOpen size={13} /> Open tasks
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => navigate("notes", { noteScope: "project", noteTarget: id })}
            >
              Shared notes
            </button>
            {isFounder && !asBool(project.archived) && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() =>
                  openAnnouncement({ scope: "project", projectId: id, projectName: name })
                }
              >
                <Megaphone size={13} /> Announce to project
              </button>
            )}
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={!manualAvailable}
              onClick={() =>
                openEditor({
                  kind: "projectEdit",
                  target: id,
                  revision: rev,
                  initial: project,
                  contextTitle: name,
                })
              }
            >
              Edit project
            </button>
          </div>
        </div>

        <div className="card">
          <div className="card-title">Description</div>
          <p style={{ margin: 0 }}>{asString(project.description) || "No description supplied."}</p>
        </div>

        <div className="card">
          <div className="card-title">Authority</div>
          <div className="row wrap small">
            <span>Owner: <strong>{resolveName(asString(project.owner_id) ?? "")}</strong></span>
            <span>
              Delegates:{" "}
              <strong>{delegates.length > 0 ? delegates.map(resolveName).join(", ") : "None"}</strong>
            </span>
          </div>
        </div>

        <JSONInspector value={project} title="Project record JSON" />
      </div>
    </div>
  );
};
