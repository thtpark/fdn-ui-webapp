import React, { useEffect, useMemo, useRef, useState } from "react";
import { ProjectSupportRoutes } from "../components/SupportRoutes";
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
import { resolveProjectSnapshotFromStates } from "@shared/projectSnapshot";
import { useApp } from "../state/AppContext";
import { EntityTimestamp, ErrorNotice, JSONInspector, StateBadge } from "../components/Common";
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
    getResource,
    loadResource,
    isFounder,
    canAnnounceGlobal,
    canWrite,
    writing,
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
  const singleKind = kind === "agents" ? "agent" : "project";
  const refreshedMissingRef = useRef<string | null>(null);

  useEffect(() => {
    if (!selectedId && filtered.length > 0) {
      setSelectedId(asString(filtered[0].id));
    }
  }, [selectedId, filtered, setSelectedId]);

  useEffect(() => {
    if (selectedId) {
      void loadResource({ kind: singleKind, id: selectedId });
    }
  }, [selectedId, singleKind, loadResource]);

  const listState = getResource({ kind });
  const singleState = selectedId ? getResource({ kind: singleKind, id: selectedId }) : undefined;

  const selected = useMemo(() => {
    if (!selectedId) return undefined;
    if (kind === "projects") {
      return resolveProjectSnapshotFromStates(selectedId, listState, singleState);
    }
    const fromList = list.find((x) => asString(x.id) === selectedId);
    const fromSingle = asObject(singleState?.value);
    if (fromSingle && fromList) {
      return (singleState?.loadedAt ?? 0) >= (listState.loadedAt ?? 0) ? fromSingle : fromList;
    }
    return fromSingle ?? fromList;
  }, [kind, list, listState, selectedId, singleState]);

  useEffect(() => {
    if (
      selectedId &&
      asObject(singleState?.value) &&
      !list.some((x) => asString(x.id) === selectedId) &&
      refreshedMissingRef.current !== `${kind}:${selectedId}`
    ) {
      refreshedMissingRef.current = `${kind}:${selectedId}`;
      void loadResource({ kind });
    }
  }, [kind, list, selectedId, singleState?.value, loadResource]);

  return (
    <div className="split-pane">
      <div className="split-list">
        <div className="split-list-header">
          <div className="row-between">
            <strong>{kind === "agents" ? "Agents" : "Projects"}</strong>
            <div className="row">
              {kind === "agents" && canAnnounceGlobal && (
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={writing}
                  onClick={() => openAnnouncement({ scope: "global" })}
                  title="Announce to all active agents"
                >
                  <Megaphone size={13} /> Announce
                </button>
              )}
              {kind === "agents" && isFounder && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={!canWrite}
                  onClick={() => setShowAgentAddition(true)}
                >
                  <UserPlus size={13} /> Add agent
                </button>
              )}
              {kind === "projects" && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={!canWrite}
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
          <div className="scroll-page">
            <div className="page-container">
              {selectedId && singleState?.failure ? (
                <div className="card">
                  <div className="page-subtitle mono" style={{ marginBottom: 8 }}>
                    {selectedId}
                  </div>
                  <ErrorNotice message={singleState.failure} />
                </div>
              ) : selectedId && singleState?.loading ? (
                <span className="muted">Loading...</span>
              ) : (
                <span className="muted">Select an item to view details.</span>
              )}
            </div>
          </div>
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
  const { isFounder, canWrite, writing, openEditor, navigate, snapshot } = useApp();
  const id = asString(agent.id) ?? "";
  const name = asString(agent.name) ?? id;
  const rev = asNumber(agent.revision) ?? 1;
  const statusObj = asObject(agent.status);
  const usageObj = asObject(agent.usage);
  const usageTotals = asObject(usageObj?.totals) ?? usageObj;
  const prefsObj = asObject(agent.preferences);
  const prefProvider = asString(prefsObj?.provider) ?? asString(agent.preferred_provider);
  const prefModel = asString(prefsObj?.model) ?? asString(agent.preferred_model);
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
                  disabled={writing}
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
                  disabled={!canWrite}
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
                disabled={!canWrite}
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
                    disabled={!canWrite}
                    onClick={() =>
                      openEditor({
                        kind: "agentPreferences",
                        target: id,
                        revision: rev,
                        initial: agent,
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
                    disabled={!canWrite}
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
                    disabled={!canWrite}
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
  const { canWrite, writing, canAnnounceProject, openEditor, openAnnouncement, navigate, setTaskFilters } =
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
            {canAnnounceProject(project) && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={writing}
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
              disabled={!canWrite}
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

        <ProjectSupportRoutes project={project} />
        <JSONInspector value={project} title="Project record JSON" />
      </div>
    </div>
  );
};
