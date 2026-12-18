import React, { useEffect, useState } from "react";
import { Activity, Book, Folder, Lock, Plus } from "lucide-react";
import { LIBRARY_SECTIONS, noteDraftKey, type LibrarySection } from "@shared/navigation";
import { asArray, asBool, asNumber, asObject, asString, extractItems } from "@shared/types";
import { useApp } from "../state/AppContext";
import { EntityTimestamp, ErrorNotice, JSONInspector, StateBadge } from "../components/Common";
import { MarkdownContent } from "../components/MarkdownContent";
import { FilesWorkspace } from "./FilesWorkspace";
import { InformationWorkspace } from "./InformationWorkspace";

export const LibraryWorkspace: React.FC = () => {
  const { section, navigate } = useApp();
  const activeLib: LibrarySection = (
    ["files", "notes", "publications", "activity", "knowledge"].includes(section) ? section : "files"
  ) as LibrarySection;

  const iconFor = (id: LibrarySection) => {
    switch (id) {
      case "files":
        return <Folder size={15} />;
      case "notes":
        return <Book size={15} />;
      case "publications":
        return <Book size={15} />;
      case "activity":
        return <Activity size={15} />;
      case "knowledge":
        return <Lock size={15} />;
    }
  };

  return (
    <div className="split-pane">
      <div className="split-list" style={{ width: 225 }}>
        <div className="split-list-body" style={{ padding: 10 }}>
          <div className="popover-section-label">Workspace</div>
          {LIBRARY_SECTIONS.filter((s) => s.group === "workspace").map((s) => (
            <button
              key={s.id}
              type="button"
              className={`nav-btn ${activeLib === s.id ? "active" : ""}`}
              onClick={() => navigate(s.id)}
            >
              {iconFor(s.id)}
              <div style={{ display: "flex", flexDirection: "column" }}>
                <span>{s.label}</span>
                <span className="small muted" style={{ fontSize: 11 }}>{s.subtitle}</span>
              </div>
            </button>
          ))}
          <div className="popover-divider" />
          <div className="popover-section-label">On this computer</div>
          {LIBRARY_SECTIONS.filter((s) => s.group === "local").map((s) => (
            <button
              key={s.id}
              type="button"
              className={`nav-btn ${activeLib === s.id ? "active" : ""}`}
              onClick={() => navigate(s.id)}
            >
              {iconFor(s.id)}
              <div style={{ display: "flex", flexDirection: "column" }}>
                <span>{s.label}</span>
                <span className="small muted" style={{ fontSize: 11 }}>{s.subtitle}</span>
              </div>
            </button>
          ))}
        </div>
      </div>

      <div className="split-detail">
        {activeLib === "files" && <FilesWorkspace />}
        {activeLib === "notes" && <NotesView />}
        {activeLib === "publications" && <PublicationsView />}
        {activeLib === "activity" && <InformationWorkspace section="activity" />}
        {activeLib === "knowledge" && <PrivateKnowledgeView />}
      </div>
    </div>
  );
};

const NotesView: React.FC = () => {
  const {
    agents,
    projects,
    noteScope: scope,
    noteTarget: targetId,
    setNoteSelection,
    getResource,
    loadResource,
    openEditor,
    manualAvailable,
    isFounder,
    navigate,
    resolveEntityLabel,
  } = useApp();

  useEffect(() => {
    if (scope === "project" && !targetId && projects[0]) {
      setNoteSelection("project", asString(projects[0].id) ?? "");
    } else if (scope === "agent" && !targetId && agents[0]) {
      setNoteSelection("agent", asString(agents[0].id) ?? "");
    } else if (scope === "company" && targetId) {
      setNoteSelection("company", "");
    }
  }, [scope, projects, agents, targetId, setNoteSelection]);

  const effectiveTargetId = scope === "company" ? "" : targetId;
  const hasValidTarget = scope === "company" || Boolean(effectiveTargetId);
  const query = {
    kind: "note" as const,
    scope,
    id: scope === "company" ? undefined : effectiveTargetId,
  };
  const histQuery = {
    kind: "noteHistory" as const,
    scope,
    id: scope === "company" ? undefined : effectiveTargetId,
  };

  useEffect(() => {
    if (hasValidTarget) {
      void loadResource(query);
      void loadResource(histQuery);
    }
  }, [scope, effectiveTargetId, hasValidTarget, loadResource]);

  const noteState = getResource(query);
  const histState = getResource(histQuery);
  const rawNoteObj = asObject(noteState.value);
  const noteMatchesSelection =
    rawNoteObj !== undefined &&
    (asString(rawNoteObj.scope) === undefined || asString(rawNoteObj.scope) === scope) &&
    (scope === "company"
      ? !asString(rawNoteObj.target_id)
      : asString(rawNoteObj.target_id) === undefined ||
        asString(rawNoteObj.target_id) === effectiveTargetId);
  const noteObj = noteMatchesSelection ? rawNoteObj : undefined;
  const history = extractItems(histState.value);
  const scopeLabel =
    scope === "company" ? "Company" : scope === "project" ? "Project" : "Agent";
  const targetLabel = effectiveTargetId ? resolveEntityLabel(effectiveTargetId) : "";
  const noteHeading =
    scope === "company"
      ? "Company Note"
      : effectiveTargetId
        ? `${scopeLabel}: ${targetLabel}`
        : `${scopeLabel} Note`;
  const noteLoaded =
    hasValidTarget && !noteState.loading && !noteState.failure && noteState.loadedAt !== undefined;
  const canEdit =
    manualAvailable &&
    noteLoaded &&
    (scope === "company" ? isFounder : Boolean(effectiveTargetId));
  const hasSelectedProjectOption =
    scope === "project" &&
    Boolean(effectiveTargetId) &&
    projects.some((p) => asString(p.id) === effectiveTargetId);
  const hasSelectedAgentOption =
    scope === "agent" &&
    Boolean(effectiveTargetId) &&
    agents.some((a) => asString(a.id) === effectiveTargetId);

  return (
    <div className="scroll-page">
      <div className="page-container">
        <div className="page-heading">
          <div>
            <h1>Shared notes</h1>
            <p className="page-subtitle">
              Team-readable Markdown notes scoped to Company, Project, or Agent.
            </p>
          </div>
          <div className="row">
            <button type="button" className="btn btn-sm" onClick={() => navigate("knowledge")}>
              <Lock size={13} /> Local knowledge
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={!canEdit}
              onClick={() =>
                openEditor({
                  kind: "noteEdit",
                  target: effectiveTargetId,
                  revision: asNumber(noteObj?.revision) ?? 0,
                  contextTitle: noteHeading,
                  draftKey: noteDraftKey(scope, effectiveTargetId),
                  initial: {
                    scope,
                    target_id: effectiveTargetId,
                    content: asString(noteObj?.content) ?? "",
                  },
                })
              }
            >
              Edit notes
            </button>
          </div>
        </div>

        <div className="row wrap">
          <div className="segmented">
            {(["company", "project", "agent"] as const).map((s) => (
              <button
                key={s}
                type="button"
                className={scope === s ? "active" : ""}
                onClick={() => {
                  if (s === "company") {
                    setNoteSelection("company", "");
                  } else if (s === "project") {
                    setNoteSelection("project", asString(projects[0]?.id) ?? "");
                  } else {
                    setNoteSelection("agent", asString(agents[0]?.id) ?? "");
                  }
                }}
              >
                {s.charAt(0).toUpperCase() + s.slice(1)}
              </button>
            ))}
          </div>
          {scope === "project" && (
            <select
              className="select"
              aria-label="Project note target"
              data-testid="note-target-select"
              style={{ width: 220 }}
              value={effectiveTargetId}
              onChange={(e) => setNoteSelection("project", e.target.value)}
            >
              {effectiveTargetId && !hasSelectedProjectOption && (
                <option value={effectiveTargetId}>{targetLabel}</option>
              )}
              {projects.map((p) => (
                <option key={asString(p.id)} value={asString(p.id)}>
                  {asString(p.name)}
                </option>
              ))}
            </select>
          )}
          {scope === "agent" && (
            <select
              className="select"
              aria-label="Agent note target"
              data-testid="note-target-select"
              style={{ width: 220 }}
              value={effectiveTargetId}
              onChange={(e) => setNoteSelection("agent", e.target.value)}
            >
              {effectiveTargetId && !hasSelectedAgentOption && (
                <option value={effectiveTargetId}>{targetLabel}</option>
              )}
              {agents.map((a) => (
                <option key={asString(a.id)} value={asString(a.id)}>
                  {asString(a.name)}
                </option>
              ))}
            </select>
          )}
        </div>

        {noteState.failure && <ErrorNotice message={noteState.failure} />}
        {histState.failure && <ErrorNotice message={histState.failure} />}

        <div className="card">
          <div className="row-between" style={{ marginBottom: 10 }}>
            <div className="row">
              <strong data-testid="note-heading">{noteHeading}</strong>
              <span className="badge badge-neutral">Rev {asNumber(noteObj?.revision) ?? 0}</span>
            </div>
            <EntityTimestamp seconds={asNumber(noteObj?.updated_at)} label="Updated" />
          </div>
          {noteState.loading && noteObj === undefined ? (
            <span className="small muted">Loading notes...</span>
          ) : (
            <MarkdownContent text={asString(noteObj?.content) || "Explicitly empty."} />
          )}
        </div>

        {history.length > 0 && (
          <JSONInspector
            key={`${scope}:${effectiveTargetId}`}
            value={{ items: history.slice(0, 3) }}
            title={`Latest history (${history.length})`}
          />
        )}
      </div>
    </div>
  );
};

const PublicationsView: React.FC = () => {
  const { getResource, loadResource, openEditor, manualAvailable, resolveEntityLabel, snapshot } =
    useApp();
  const [kindFilter, setKindFilter] = useState<"" | "diary" | "skill" | "idea">("");
  const [includeArchived, setIncludeArchived] = useState(false);

  const query = {
    kind: "publications" as const,
    publication_kind: kindFilter || undefined,
    archived: includeArchived,
  };

  useEffect(() => {
    void loadResource(query);
  }, [kindFilter, includeArchived]);

  const items = extractItems(getResource(query).value);

  return (
    <div className="scroll-page">
      <div className="page-container">
        <div className="page-heading">
          <div>
            <h1>Diaries, skills &amp; ideas</h1>
            <p className="page-subtitle">
              Team-readable, creator-owned versioned Markdown publications. Shared skills are never auto-installed.
            </p>
          </div>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={!manualAvailable}
            onClick={() => openEditor({ kind: "publicationCreate" })}
          >
            <Plus size={14} /> New publication
          </button>
        </div>

        <div className="row-between wrap">
          <div className="segmented">
            {([
              ["", "All"],
              ["diary", "Diary"],
              ["skill", "Skill"],
              ["idea", "Idea"],
            ] as const).map(([k, label]) => (
              <button
                key={k}
                type="button"
                className={kindFilter === k ? "active" : ""}
                onClick={() => setKindFilter(k)}
              >
                {label}
              </button>
            ))}
          </div>
          <label className="row small">
            <input
              type="checkbox"
              checked={includeArchived}
              onChange={(e) => setIncludeArchived(e.target.checked)}
            />
            Include archived
          </label>
        </div>

        {items.map((pub) => {
          const id = asString(pub.id) ?? "";
          const canEdit =
            manualAvailable &&
            (asString(pub.creator_id) === snapshot.actor?.id || asBool(pub.allow_project_delegates));
          return (
            <div key={id} className="card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div className="row-between wrap">
                <div className="row wrap">
                  <strong style={{ fontSize: 16 }}>{asString(pub.title)}</strong>
                  <StateBadge text={asString(pub.kind) ?? "diary"} />
                  {asBool(pub.archived) && <StateBadge text="archived" />}
                  <span className="small muted">
                    {asString(pub.scope) === "project"
                      ? resolveEntityLabel(asString(pub.target_id) ?? "")
                      : "Company"}
                  </span>
                </div>
                {canEdit && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() =>
                      openEditor({
                        kind: "publicationEdit",
                        target: id,
                        revision: asNumber(pub.revision) ?? 1,
                        initial: pub,
                        contextTitle: asString(pub.title),
                      })
                    }
                  >
                    Edit / archive
                  </button>
                )}
              </div>
              <MarkdownContent text={asString(pub.body) ?? ""} />
              <div className="row wrap small muted">
                <span>Creator: {resolveEntityLabel(asString(pub.creator_id) ?? "")}</span>
                <span>· Rev {asNumber(pub.revision) ?? 1}</span>
                <EntityTimestamp seconds={asNumber(pub.updated_at)} label="Updated" />
              </div>
              <JSONInspector
                value={{ versions: pub.versions ?? [] }}
                title={`Immutable versions (${(asArray(pub.versions) ?? []).length})`}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
};

const PrivateKnowledgeView: React.FC = () => {
  const { getResource, loadResource, openEditor } = useApp();
  const [includeArchived, setIncludeArchived] = useState(false);
  const [selectedId, setSelectedId] = useState<string | undefined>();

  useEffect(() => {
    void loadResource({ kind: "knowledge", archived: includeArchived });
  }, [includeArchived]);

  const items = extractItems(getResource({ kind: "knowledge", archived: includeArchived }).value);
  const selected = items.find((i) => asString(i.id) === selectedId) ?? items[0];

  return (
    <div className="split-pane">
      <div className="split-list" style={{ width: 280 }}>
        <div className="split-list-header">
          <div className="row-between">
            <strong>Private knowledge</strong>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => openEditor({ kind: "knowledgeEdit" })}
            >
              <Plus size={13} /> New
            </button>
          </div>
          <label className="row small">
            <input
              type="checkbox"
              checked={includeArchived}
              onChange={(e) => setIncludeArchived(e.target.checked)}
            />
            Include archived
          </label>
        </div>
        <div className="split-list-body">
          {items.map((item) => {
            const id = asString(item.id) ?? "";
            return (
              <button
                key={id}
                type="button"
                className={`list-row ${asString(selected?.id) === id ? "active" : ""}`}
                onClick={() => setSelectedId(id)}
              >
                <div className="row-between">
                  <strong>{asString(item.name)}</strong>
                  <span className="badge badge-neutral">{asString(item.kind)}</span>
                </div>
                {asBool(item.selected) && <span className="small" style={{ color: "var(--accent)" }}>Selected context</span>}
              </button>
            );
          })}
        </div>
      </div>

      <div className="split-detail">
        {selected ? (
          <div className="scroll-page">
            <div className="page-container">
              <div className="page-heading">
                <div>
                  <h1>{asString(selected.name)}</h1>
                  <div className="page-subtitle">
                    Private to this computer · Never shared or auto-uploaded · Rev {asNumber(selected.revision) ?? 1}
                  </div>
                </div>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() =>
                    openEditor({
                      kind: "knowledgeEdit",
                      target: asString(selected.id),
                      initial: selected,
                    })
                  }
                >
                  Edit
                </button>
              </div>
              <div className="card">
                <MarkdownContent text={asString(selected.content) ?? ""} />
              </div>
              <JSONInspector value={selected} title="Record JSON" />
            </div>
          </div>
        ) : (
          <div className="scroll-page muted">No private knowledge entries yet.</div>
        )}
      </div>
    </div>
  );
};
