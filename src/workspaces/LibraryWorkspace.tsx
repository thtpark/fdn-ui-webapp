import React, { useEffect, useMemo, useState } from "react";
import { Activity, Book, ChevronDown, ChevronRight, Folder, Lock, Plus } from "lucide-react";
import { LIBRARY_SECTIONS, type LibrarySection } from "@shared/navigation";
import { canEditPublication, normalizePublicationVersion, publicationCreatorId } from "@shared/publicationPolicy";
import type { JSONObject, ReadQuery } from "@shared/types";
import { asBool, asNumber, asObject, asString, extractItems } from "@shared/types";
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
    getResource,
    loadResource,
    openEditor,
    manualAvailable,
    isFounder,
    navigate,
    resolveEntityLabel,
  } = useApp();

  const [scope, setScope] = useState<"company" | "project" | "agent">("company");
  const [targetId, setTargetId] = useState<string>("");

  useEffect(() => {
    if (scope === "project" && !targetId && projects[0]) {
      setTargetId(asString(projects[0].id) ?? "");
    } else if (scope === "agent" && !targetId && agents[0]) {
      setTargetId(asString(agents[0].id) ?? "");
    } else if (scope === "company") {
      setTargetId("");
    }
  }, [scope, projects, agents, targetId]);

  const query = { kind: "note" as const, scope, id: scope === "company" ? undefined : targetId };
  const histQuery = {
    kind: "noteHistory" as const,
    scope,
    id: scope === "company" ? undefined : targetId,
  };

  useEffect(() => {
    if (scope === "company" || targetId) {
      void loadResource(query);
      void loadResource(histQuery);
    }
  }, [scope, targetId]);

  const noteObj = asObject(getResource(query).value);
  const history = extractItems(getResource(histQuery).value);
  const canEdit =
    manualAvailable &&
    (scope === "company" ? isFounder : Boolean(targetId));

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
                  target: targetId,
                  revision: asNumber(noteObj?.revision) ?? 0,
                  initial: {
                    scope,
                    target_id: targetId,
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
                  setScope(s);
                  setTargetId("");
                }}
              >
                {s.charAt(0).toUpperCase() + s.slice(1)}
              </button>
            ))}
          </div>
          {scope === "project" && (
            <select className="select" style={{ width: 220 }} value={targetId} onChange={(e) => setTargetId(e.target.value)}>
              {projects.map((p) => (
                <option key={asString(p.id)} value={asString(p.id)}>
                  {asString(p.name)}
                </option>
              ))}
            </select>
          )}
          {scope === "agent" && (
            <select className="select" style={{ width: 220 }} value={targetId} onChange={(e) => setTargetId(e.target.value)}>
              {agents.map((a) => (
                <option key={asString(a.id)} value={asString(a.id)}>
                  {asString(a.name)}
                </option>
              ))}
            </select>
          )}
        </div>

        <div className="card">
          <div className="row-between" style={{ marginBottom: 10 }}>
            <div className="row">
              <strong>
                {scope === "company" ? "Company Note" : `${scope}: ${resolveEntityLabel(targetId)}`}
              </strong>
              <span className="badge badge-neutral">Rev {asNumber(noteObj?.revision) ?? 0}</span>
            </div>
            <EntityTimestamp seconds={asNumber(noteObj?.updated_at)} label="Updated" />
          </div>
          <MarkdownContent text={asString(noteObj?.content) || "Explicitly empty."} />
        </div>

        {history.length > 0 && (
          <JSONInspector value={{ items: history.slice(0, 3) }} title={`Latest history (${history.length})`} />
        )}
      </div>
    </div>
  );
};

const PublicationCard: React.FC<{
  pub: JSONObject;
  projects: JSONObject[];
  actorId: string | undefined;
  manualAvailable: boolean;
  resolveEntityLabel: (id: string) => string;
  onEdit: (pub: JSONObject) => void;
}> = ({ pub, projects, actorId, manualAvailable, resolveEntityLabel, onEdit }) => {
  const { getResource, loadResource } = useApp();
  const [versionsOpen, setVersionsOpen] = useState(false);

  const id = asString(pub.id) ?? "";
  const revision = asNumber(pub.revision) ?? 1;
  const versionId = asString(pub.version_id) ?? "";
  const scope = asString(pub.scope) ?? "company";
  const targetId = asString(pub.target_id) ?? "";
  const createdBy = publicationCreatorId(pub);
  const updatedBy = asString(pub.updated_by) ?? "";
  const allowProjectEdits = asBool(pub.allow_project_edits) === true;
  const archived = asBool(pub.archived) === true;

  const authorizedToEdit = canEditPublication(actorId, pub, projects);
  const versionsQuery = useMemo<ReadQuery>(() => ({ kind: "publicationVersions", id }), [id]);
  const versionsState = getResource(versionsQuery);

  useEffect(() => {
    if (!id) return;
    void loadResource(versionsQuery);
  }, [id, revision, versionId, versionsQuery, loadResource]);

  const versions = useMemo(
    () => extractItems(versionsState.value).map(normalizePublicationVersion),
    [versionsState.value],
  );

  const scopeLabel =
    scope === "project" || scope === "agent"
      ? resolveEntityLabel(targetId)
      : "Company";

  return (
    <div
      className="card"
      data-testid={`publication-card-${id}`}
      style={{ display: "flex", flexDirection: "column", gap: 10 }}
    >
      <div className="row-between wrap">
        <div className="row wrap">
          <strong style={{ fontSize: 16 }}>{asString(pub.title)}</strong>
          <StateBadge text={asString(pub.kind) ?? "diary"} />
          {archived && <StateBadge text="archived" />}
          <span className="small muted">{scopeLabel}</span>
          {scope === "project" && allowProjectEdits && (
            <span className="badge badge-neutral">Project delegate edits</span>
          )}
        </div>
        {authorizedToEdit && (
          <button
            type="button"
            className="btn btn-sm"
            disabled={!manualAvailable}
            onClick={() => onEdit(pub)}
          >
            Edit / archive
          </button>
        )}
      </div>
      <MarkdownContent text={asString(pub.body) ?? ""} />
      <div className="row wrap small muted">
        <span>Creator: {createdBy ? resolveEntityLabel(createdBy) : "Unknown"}</span>
        {updatedBy && updatedBy !== createdBy && (
          <span>· Updated by: {resolveEntityLabel(updatedBy)}</span>
        )}
        <span>· Rev {revision}</span>
        <EntityTimestamp seconds={asNumber(pub.updated_at)} label="Updated" />
      </div>
      <div
        data-testid={`publication-versions-${id}`}
        style={{ border: "1px solid var(--border)", borderRadius: 8, padding: "8px 12px" }}
      >
        <button
          type="button"
          className="row"
          aria-expanded={versionsOpen}
          style={{
            background: "none",
            border: "none",
            padding: 0,
            cursor: "pointer",
            fontWeight: 600,
            fontSize: 13,
          }}
          onClick={() => setVersionsOpen((o) => !o)}
        >
          {versionsOpen ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
          {versionsState.loading && versionsState.value === undefined
            ? "Immutable versions (loading...)"
            : `Immutable versions (${versions.length})`}
        </button>
        {versionsState.failure && (
          <div style={{ marginTop: 8 }}>
            <ErrorNotice message={versionsState.failure} />
          </div>
        )}
        {versionsOpen && (
          <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 10 }}>
            {versions.length === 0 ? (
              <span className="small muted">
                {versionsState.loading
                  ? "Loading immutable versions..."
                  : "No immutable versions recorded."}
              </span>
            ) : (
              versions.map((ver) => (
                <div
                  key={ver.id || `${id}-rev-${ver.revision}`}
                  data-testid={`publication-version-${id}-v${ver.revision}`}
                  style={{
                    border: "1px solid var(--border)",
                    borderRadius: 6,
                    padding: "8px 10px",
                    display: "flex",
                    flexDirection: "column",
                    gap: 6,
                  }}
                >
                  <div className="row-between wrap">
                    <div className="row wrap">
                      <strong>Version {ver.revision}</strong>
                      {ver.id && ver.id === versionId && <StateBadge text="current" />}
                      {ver.archived && <StateBadge text="archived" />}
                    </div>
                    <EntityTimestamp seconds={ver.updatedAt ?? ver.createdAt} label="Published" />
                  </div>
                  <div className="row wrap small muted">
                    <span>
                      Author: {ver.updatedBy ? resolveEntityLabel(ver.updatedBy) : "Unknown"}
                    </span>
                    {ver.id && <span className="mono">{ver.id}</span>}
                  </div>
                  <div style={{ fontWeight: 600 }}>{ver.title}</div>
                  <MarkdownContent text={ver.body} />
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  );
};

const PublicationsView: React.FC = () => {
  const {
    getResource,
    loadResource,
    openEditor,
    manualAvailable,
    resolveEntityLabel,
    snapshot,
    projects,
    publicationKindFilter,
    setPublicationKindFilter,
    publicationIncludeArchived,
    setPublicationIncludeArchived,
    activePublicationsQuery,
  } = useApp();

  useEffect(() => {
    void loadResource(activePublicationsQuery);
  }, [activePublicationsQuery, loadResource]);

  const publicationsState = getResource(activePublicationsQuery);
  const items = extractItems(publicationsState.value);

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
                className={publicationKindFilter === k ? "active" : ""}
                onClick={() => setPublicationKindFilter(k)}
              >
                {label}
              </button>
            ))}
          </div>
          <label className="row small">
            <input
              type="checkbox"
              checked={publicationIncludeArchived}
              onChange={(e) => setPublicationIncludeArchived(e.target.checked)}
            />
            Include archived
          </label>
        </div>

        {publicationsState.failure && <ErrorNotice message={publicationsState.failure} />}
        {!publicationsState.loading && !publicationsState.failure && items.length === 0 && (
          <div className="card muted">No publications match the current filter.</div>
        )}

        {items.map((pub) => {
          const id = asString(pub.id) ?? "";
          return (
            <PublicationCard
              key={id}
              pub={pub}
              projects={projects}
              actorId={snapshot.actor?.id}
              manualAvailable={manualAvailable}
              resolveEntityLabel={resolveEntityLabel}
              onEdit={(targetPub) =>
                openEditor({
                  kind: "publicationEdit",
                  target: asString(targetPub.id) ?? "",
                  revision: asNumber(targetPub.revision) ?? 1,
                  initial: targetPub,
                  contextTitle: asString(targetPub.title),
                })
              }
            />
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
