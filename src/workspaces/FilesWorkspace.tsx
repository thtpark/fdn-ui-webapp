import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Bot,
  CheckCircle2,
  Code,
  Copy,
  Download,
  FileText,
  Folder,
  Globe,
  Grid,
  Image as ImageIcon,
  List as ListIcon,
  RefreshCw,
  Search,
  Send,
  Share2,
  Trash2,
  Upload,
  UserCheck,
  X,
} from "lucide-react";
import type { JSONObject } from "@shared/types";
import { asBool, asNumber, asObject, asString, extractItems } from "@shared/types";
import {
  buildFileDeleteMutation,
  buildFileGrantMutation,
  buildFilePublishMutation,
  fileAccessLabel,
  fileHasExplicitGrantList,
  fileMediaType,
  fileRevision,
  fileSharedWith,
  fileShortAccessBadge,
  fileState,
  fileTransferRecipient,
  formatFileOwnerError,
  formatFileOwnerOutcome,
  isFileAutoDelete,
  isFileDeleted,
  isFileOwner,
  isFileRegistryCustody,
  isFileSharedWithActor,
  isFileTeamReadable,
  validateFileOwnerReason,
} from "@shared/fileOwnerOps";
import { useApp } from "../state/AppContext";
import { EntityTimestamp, ErrorNotice, formatBytes, JSONInspector, StateBadge } from "../components/Common";

type FileLocation =
  | "all"
  | "team"
  | "mine"
  | "shared_with_me"
  | "transfers"
  | "media"
  | "docs"
  | "code"
  | "trash";

export const FilesWorkspace: React.FC = () => {
  const {
    snapshot,
    agents,
    selectedFileId,
    setSelectedFileId,
    getResource,
    loadResource,
    executeMutation,
    manualAvailable,
    isFounder,
    navigate,
    resolveEntityLabel,
    setNotice,
  } = useApp();

  const [location, setLocation] = useState<FileLocation>("all");
  const [viewMode, setViewMode] = useState<"grid" | "list">("grid");
  const [sortBy, setSortBy] = useState<"date" | "name" | "size" | "kind">("date");
  const [search, setSearch] = useState("");
  const [showInspector, setShowInspector] = useState(true);
  const [showUploadModal, setShowUploadModal] = useState(false);
  const [showShareModal, setShowShareModal] = useState(false);
  const [showDeleteModal, setShowDeleteModal] = useState(false);

  // Owner operation state (publish / grant / revoke / delete)
  const [shareFileId, setShareFileId] = useState<string | null>(null);
  const [shareTargetSnapshot, setShareTargetSnapshot] = useState<JSONObject | null>(null);
  const [shareExpectedRevision, setShareExpectedRevision] = useState<number | undefined>();
  const [shareReason, setShareReason] = useState("");
  const [shareError, setShareError] = useState<string | null>(null);
  const [shareErrorCode, setShareErrorCode] = useState<string | undefined>();
  const [shareOutcome, setShareOutcome] = useState<{ kind: "success" | "warning"; message: string } | null>(null);

  const [deleteFileId, setDeleteFileId] = useState<string | null>(null);
  const [deleteTargetSnapshot, setDeleteTargetSnapshot] = useState<JSONObject | null>(null);
  const [deleteExpectedRevision, setDeleteExpectedRevision] = useState<number | undefined>();
  const [deleteReason, setDeleteReason] = useState("");
  const [deleteConfirmed, setDeleteConfirmed] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleteErrorCode, setDeleteErrorCode] = useState<string | undefined>();

  const [pendingOwnerAction, setPendingOwnerAction] = useState<string | null>(null);
  const [workspaceOutcome, setWorkspaceOutcome] = useState<{
    kind: "success" | "warning";
    message: string;
    fileId?: string;
    deleted?: boolean;
  } | null>(null);

  const shareReasonRef = useRef<HTMLInputElement | null>(null);
  const deleteReasonRef = useRef<HTMLInputElement | null>(null);

  // Upload form
  const [uploadName, setUploadName] = useState("");
  const [uploadSize, setUploadSize] = useState(0);
  const [uploadMime, setUploadMime] = useState("application/octet-stream");
  const [uploadPreviewUrl, setUploadPreviewUrl] = useState<string | undefined>();
  const [uploadVisibility, setUploadVisibility] = useState<"private" | "team" | "transfer">("team");
  const [uploadRecipient, setUploadRecipient] = useState("");
  const [uploadAutoDelete, setUploadAutoDelete] = useState(true);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const inManualMode =
    snapshot.connected &&
    snapshot.actor?.active === true &&
    snapshot.actor?.mode === "manual";

  useEffect(() => {
    void loadResource({ kind: "files", archived: location === "trash" });
  }, [location, loadResource]);

  const activeFiles = extractItems(getResource({ kind: "files", archived: false }).value);
  const archivedFiles = extractItems(getResource({ kind: "files", archived: true }).value);
  const rawFiles = location === "trash" ? archivedFiles : activeFiles;

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const actorId = snapshot.actor?.id ?? "";
    return rawFiles
      .filter((f) => {
        const deleted = isFileDeleted(f);
        if (location === "trash") return deleted;
        if (deleted) return false;
        const mime = fileMediaType(f);
        const name = (asString(f.name) ?? "").toLowerCase();
        if (location === "team" && !isFileTeamReadable(f)) return false;
        if (location === "mine" && asString(f.owner_id) !== actorId) return false;
        if (location === "shared_with_me" && !isFileSharedWithActor(f, actorId)) return false;
        if (location === "transfers" && !fileTransferRecipient(f)) return false;
        if (location === "media" && !mime.startsWith("image/") && !mime.startsWith("video/")) {
          return false;
        }
        if (
          location === "docs" &&
          !mime.includes("markdown") &&
          !mime.includes("pdf") &&
          !mime.includes("text")
        ) {
          return false;
        }
        if (location === "code" && !mime.includes("json") && !name.endsWith(".ts") && !name.endsWith(".go")) {
          return false;
        }
        if (q && !name.includes(q)) return false;
        return true;
      })
      .sort((a, b) => {
        if (sortBy === "name") return (asString(a.name) ?? "").localeCompare(asString(b.name) ?? "");
        if (sortBy === "size") return (asNumber(b.size) ?? 0) - (asNumber(a.size) ?? 0);
        if (sortBy === "kind") {
          return fileMediaType(a).localeCompare(fileMediaType(b));
        }
        return (asNumber(b.created_at) ?? 0) - (asNumber(a.created_at) ?? 0);
      });
  }, [rawFiles, location, search, sortBy, snapshot.actor?.id]);

  useEffect(() => {
    if (!selectedFileId && filtered.length > 0) {
      setSelectedFileId(asString(filtered[0].id));
    }
  }, [selectedFileId, filtered, setSelectedFileId]);

  const selectedDetailState = selectedFileId
    ? getResource({ kind: "file", id: selectedFileId })
    : undefined;
  const selectedDetail = !selectedDetailState?.failure
    ? asObject(selectedDetailState?.value)
    : undefined;

  const selected = useMemo(() => {
    const listItem = filtered.find((f) => asString(f.id) === selectedFileId);
    if (!listItem) return undefined;
    if (
      selectedDetail &&
      asString(selectedDetail.id) === asString(listItem.id) &&
      (location === "trash" ? isFileDeleted(selectedDetail) : !isFileDeleted(selectedDetail)) &&
      (fileRevision(selectedDetail) ?? 0) > (fileRevision(listItem) ?? 0)
    ) {
      return selectedDetail;
    }
    return listItem;
  }, [filtered, selectedFileId, selectedDetail, location]);

  const findLiveFileById = (id: string | null): JSONObject | undefined => {
    if (!id) return undefined;
    const candidates: JSONObject[] = [];
    const detailState = getResource({ kind: "file", id });
    const detailObj = !detailState.failure ? asObject(detailState.value) : undefined;
    if (detailObj && asString(detailObj.id) === id) candidates.push(detailObj);
    const activeMatch = activeFiles.find((f) => asString(f.id) === id);
    if (activeMatch) candidates.push(activeMatch);
    const archivedMatch = archivedFiles.find((f) => asString(f.id) === id);
    if (archivedMatch) candidates.push(archivedMatch);
    if (candidates.length === 0) return undefined;
    return candidates.reduce((best, item) =>
      (fileRevision(item) ?? 0) > (fileRevision(best) ?? 0) ? item : best,
    );
  };

  const shareTarget = showShareModal
    ? findLiveFileById(shareFileId) ?? shareTargetSnapshot ?? undefined
    : undefined;
  const deleteTarget = showDeleteModal
    ? findLiveFileById(deleteFileId) ?? deleteTargetSnapshot ?? undefined
    : undefined;

  const openShareModal = (file: JSONObject) => {
    const id = asString(file.id) ?? null;
    setShareFileId(id);
    setShareTargetSnapshot(file);
    setShareExpectedRevision(fileRevision(file));
    setShareReason("");
    setShareError(null);
    setShareErrorCode(undefined);
    setShareOutcome(null);
    setShowShareModal(true);
  };

  const closeShareModal = () => {
    if (pendingOwnerAction !== null) return;
    setShowShareModal(false);
    setShareError(null);
    setShareErrorCode(undefined);
    setShareOutcome(null);
  };

  const openDeleteModal = (file: JSONObject) => {
    const id = asString(file.id) ?? null;
    setDeleteFileId(id);
    setDeleteTargetSnapshot(file);
    setDeleteExpectedRevision(fileRevision(file));
    setDeleteReason("");
    setDeleteConfirmed(false);
    setDeleteError(null);
    setDeleteErrorCode(undefined);
    setShowDeleteModal(true);
  };

  const closeDeleteModal = () => {
    if (pendingOwnerAction !== null) return;
    setShowDeleteModal(false);
    setDeleteError(null);
    setDeleteErrorCode(undefined);
  };

  const reloadFileForModal = async (fileId: string, which: "share" | "delete") => {
    setPendingOwnerAction("reload");
    try {
      const [detailRes] = await Promise.all([
        loadResource({ kind: "file", id: fileId }),
        loadResource({ kind: "files", archived: false }),
        loadResource({ kind: "files", archived: true }),
      ]);
      const fresh = !detailRes.failure ? asObject(detailRes.value) : undefined;
      const freshRev = fresh ? fileRevision(fresh) : undefined;
      if (which === "share") {
        if (fresh) setShareTargetSnapshot(fresh);
        if (freshRev !== undefined) setShareExpectedRevision(freshRev);
        setShareError(null);
        setShareErrorCode(undefined);
      } else {
        if (fresh) setDeleteTargetSnapshot(fresh);
        if (freshRev !== undefined) setDeleteExpectedRevision(freshRev);
        setDeleteError(null);
        setDeleteErrorCode(undefined);
      }
    } finally {
      setPendingOwnerAction(null);
    }
  };

  const handlePublishSubmit = async () => {
    if (!shareTarget) return;
    const fileId = asString(shareTarget.id) ?? "";
    const fileName = asString(shareTarget.name) ?? fileId;
    const validation = validateFileOwnerReason(shareReason, "publish");
    if (!validation.valid) {
      setShareError(validation.error ?? "Enter a reason before publishing.");
      setShareErrorCode("invalid");
      setShareOutcome(null);
      shareReasonRef.current?.focus();
      return;
    }

    setPendingOwnerAction("publish");
    setShareError(null);
    setShareErrorCode(undefined);
    setShareOutcome(null);
    try {
      const res = await executeMutation(
        buildFilePublishMutation(fileId, validation.reason, shareExpectedRevision),
        { refreshQueries: [{ kind: "files", archived: false }, { kind: "file", id: fileId }] },
      );
      if (!res.ok) {
        setShareError(
          formatFileOwnerError({ action: "publish", message: res.error, code: res.errorCode }),
        );
        setShareErrorCode(res.errorCode);
        return;
      }
      const outcome = formatFileOwnerOutcome({
        action: "publish",
        fileName,
        previousRevision: shareExpectedRevision,
        result: res.result,
      });
      const updated = asObject(res.result);
      if (updated) setShareTargetSnapshot(updated);
      if (outcome.nextRevision !== undefined) setShareExpectedRevision(outcome.nextRevision);
      setShareReason("");
      setShareOutcome({ kind: outcome.kind, message: outcome.message });
      setWorkspaceOutcome({ kind: outcome.kind, message: outcome.message, fileId });
      setNotice(outcome.message);
    } finally {
      setPendingOwnerAction(null);
    }
  };

  const handleGrantSubmit = async (agentId: string, agentName: string, revoke: boolean) => {
    if (!shareTarget) return;
    const fileId = asString(shareTarget.id) ?? "";
    const fileName = asString(shareTarget.name) ?? fileId;
    const action = revoke ? "revoke" : "grant";
    const validation = validateFileOwnerReason(shareReason, action);
    if (!validation.valid) {
      setShareError(validation.error ?? "Enter a reason before changing file grants.");
      setShareErrorCode("invalid");
      setShareOutcome(null);
      shareReasonRef.current?.focus();
      return;
    }

    setPendingOwnerAction(`${action}:${agentId}`);
    setShareError(null);
    setShareErrorCode(undefined);
    setShareOutcome(null);
    try {
      const res = await executeMutation(
        buildFileGrantMutation(fileId, agentId, revoke, validation.reason, shareExpectedRevision),
        { refreshQueries: [{ kind: "files", archived: false }, { kind: "file", id: fileId }] },
      );
      if (!res.ok) {
        setShareError(
          formatFileOwnerError({ action, message: res.error, code: res.errorCode }),
        );
        setShareErrorCode(res.errorCode);
        return;
      }
      const outcome = formatFileOwnerOutcome({
        action,
        fileName,
        actorLabel: agentName,
        agentId,
        previousRevision: shareExpectedRevision,
        result: res.result,
      });
      const updated = asObject(res.result);
      if (updated) setShareTargetSnapshot(updated);
      if (outcome.nextRevision !== undefined) setShareExpectedRevision(outcome.nextRevision);
      setShareReason("");
      setShareOutcome({ kind: outcome.kind, message: outcome.message });
      setWorkspaceOutcome({ kind: outcome.kind, message: outcome.message, fileId });
      setNotice(outcome.message);
    } finally {
      setPendingOwnerAction(null);
    }
  };

  const handleDeleteSubmit = async () => {
    if (!deleteTarget) return;
    const fileId = asString(deleteTarget.id) ?? "";
    const fileName = asString(deleteTarget.name) ?? fileId;
    const validation = validateFileOwnerReason(deleteReason, "delete");
    if (!validation.valid) {
      setDeleteError(validation.error ?? "Enter a reason before deleting file bytes.");
      setDeleteErrorCode("invalid");
      deleteReasonRef.current?.focus();
      return;
    }
    if (!deleteConfirmed) {
      setDeleteError("Confirm deletion before removing file bytes.");
      setDeleteErrorCode("invalid");
      return;
    }

    setPendingOwnerAction("delete");
    setDeleteError(null);
    setDeleteErrorCode(undefined);
    try {
      const res = await executeMutation(
        buildFileDeleteMutation(fileId, validation.reason, deleteExpectedRevision),
        {
          refreshQueries: [
            { kind: "files", archived: false },
            { kind: "files", archived: true },
            { kind: "file", id: fileId },
          ],
        },
      );
      if (!res.ok) {
        setDeleteError(
          formatFileOwnerError({ action: "delete", message: res.error, code: res.errorCode }),
        );
        setDeleteErrorCode(res.errorCode);
        return;
      }
      const outcome = formatFileOwnerOutcome({
        action: "delete",
        fileName,
        previousRevision: deleteExpectedRevision,
        result: res.result,
      });
      setWorkspaceOutcome({
        kind: outcome.kind,
        message: outcome.message,
        fileId,
        deleted: outcome.kind === "success",
      });
      setNotice(outcome.message);
      setShowDeleteModal(false);
      setDeleteReason("");
      setDeleteConfirmed(false);
    } finally {
      setPendingOwnerAction(null);
    }
  };

  const handleFilePicked = (file: File) => {
    setUploadName(file.name);
    setUploadSize(file.size);
    setUploadMime(file.type || "application/octet-stream");
    if (file.type.startsWith("image/") && file.size < 2 * 1024 * 1024) {
      const reader = new FileReader();
      reader.onload = () => setUploadPreviewUrl(String(reader.result));
      reader.readAsDataURL(file);
    } else {
      setUploadPreviewUrl(undefined);
    }
  };

  const handleUploadSubmit = async () => {
    if (!uploadName.trim()) return;
    const res = await executeMutation(
      {
        kind: "fileBegin",
        body: {
          name: uploadName.trim(),
          size: uploadSize,
          mime_type: uploadMime,
          published: uploadVisibility === "team",
          recipient_id: uploadVisibility === "transfer" ? uploadRecipient : null,
          shared_with: uploadVisibility === "transfer" && uploadRecipient ? [uploadRecipient] : [],
          auto_delete_after_download: uploadVisibility === "transfer" && uploadAutoDelete,
          preview_url: uploadPreviewUrl ?? null,
        },
      },
      { refreshQueries: [{ kind: "files", archived: false }] },
    );
    if (res.ok) {
      setShowUploadModal(false);
      setUploadName("");
      setUploadSize(0);
      setUploadPreviewUrl(undefined);
    }
  };

  const locations: Array<{ id: FileLocation; label: string; icon: React.ReactNode }> = [
    { id: "all", label: "All Shared Files", icon: <Folder size={14} /> },
    { id: "team", label: "Shared with Team", icon: <Globe size={14} /> },
    { id: "mine", label: "Shared by Me", icon: <Upload size={14} /> },
    { id: "shared_with_me", label: "Shared with Me", icon: <UserCheck size={14} /> },
    { id: "transfers", label: "Direct Transfers", icon: <Send size={14} /> },
    { id: "media", label: "Images & Videos", icon: <ImageIcon size={14} /> },
    { id: "docs", label: "Documents", icon: <FileText size={14} /> },
    { id: "code", label: "Code & Keys", icon: <Code size={14} /> },
    { id: "trash", label: "Recently Deleted", icon: <Trash2 size={14} /> },
  ];

  return (
    <div className="split-pane">
      {/* Locations Sidebar */}
      <div className="split-list" style={{ width: 220 }}>
        <div className="split-list-header">
          <div className="row-between">
            <strong>Locations</strong>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={!manualAvailable}
              onClick={() => {
                setUploadRecipient(
                  asString(agents.find((a) => asString(a.id) !== snapshot.actor?.id)?.id) ?? "",
                );
                setShowUploadModal(true);
              }}
            >
              <Upload size={12} /> Upload
            </button>
          </div>
        </div>
        <div className="split-list-body">
          {locations.map((loc) => (
            <button
              key={loc.id}
              type="button"
              className={`nav-btn ${location === loc.id ? "active" : ""}`}
              onClick={() => setLocation(loc.id)}
            >
              {loc.icon}
              <span>{loc.label}</span>
            </button>
          ))}
        </div>
      </div>

      {/* Main Browser */}
      <div className="split-detail">
        <div
          className="row-between wrap"
          style={{ padding: "10px 16px", borderBottom: "1px solid var(--border)", background: "var(--bg-card)" }}
        >
          <div className="row" style={{ flex: 1, maxWidth: 320 }}>
            <Search size={14} className="muted" />
            <input
              className="input"
              placeholder="Search loaded files..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <div className="row">
            <select
              className="select"
              style={{ width: 140 }}
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as typeof sortBy)}
            >
              <option value="date">Date Added</option>
              <option value="name">Name</option>
              <option value="size">Size</option>
              <option value="kind">Kind</option>
            </select>
            <div className="segmented">
              <button
                type="button"
                className={viewMode === "grid" ? "active" : ""}
                onClick={() => setViewMode("grid")}
              >
                <Grid size={13} />
              </button>
              <button
                type="button"
                className={viewMode === "list" ? "active" : ""}
                onClick={() => setViewMode("list")}
              >
                <ListIcon size={13} />
              </button>
            </div>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setShowInspector((s) => !s)}
            >
              {showInspector ? "Hide inspector" : "Inspector"}
            </button>
          </div>
        </div>

        {workspaceOutcome && (
          <div style={{ padding: "10px 16px 0" }}>
            <div
              className={workspaceOutcome.kind === "success" ? "outcome-notice" : "error-notice"}
              role={workspaceOutcome.kind === "success" ? "status" : "alert"}
              data-testid="files-outcome-banner"
              style={{ alignItems: "center" }}
            >
              {workspaceOutcome.kind === "success" && (
                <CheckCircle2 size={16} style={{ flexShrink: 0 }} />
              )}
              <span style={{ flex: 1 }}>{workspaceOutcome.message}</span>
              {workspaceOutcome.deleted && location !== "trash" && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    if (workspaceOutcome.fileId) setSelectedFileId(workspaceOutcome.fileId);
                    setLocation("trash");
                  }}
                >
                  View in Recently Deleted
                </button>
              )}
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                aria-label="Dismiss file outcome"
                onClick={() => setWorkspaceOutcome(null)}
              >
                <X size={14} />
              </button>
            </div>
          </div>
        )}

        <div style={{ flex: 1, overflowY: "auto" }}>
          {filtered.length === 0 ? (
            <div style={{ padding: 32, textAlign: "center" }} className="muted">
              No files in this location.
            </div>
          ) : viewMode === "grid" ? (
            <div className="files-grid">
              {filtered.map((f) => {
                const id = asString(f.id) ?? "";
                const preview = asString(f.preview_url);
                return (
                  <button
                    key={id}
                    type="button"
                    className={`file-tile ${selectedFileId === id ? "active" : ""}`}
                    onClick={() => setSelectedFileId(id)}
                  >
                    <div className="file-thumb">
                      {preview ? (
                        <img src={preview} alt={asString(f.name) ?? "Preview"} />
                      ) : (
                        <FileText size={32} className="muted" />
                      )}
                    </div>
                    <strong style={{ fontSize: 12.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {asString(f.name)}
                    </strong>
                    <div className="row-between small muted">
                      <span>{formatBytes(asNumber(f.size))}</span>
                      <span>{fileShortAccessBadge(f)}</span>
                    </div>
                  </button>
                );
              })}
            </div>
          ) : (
            <table className="data-table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Date Added</th>
                  <th>Size</th>
                  <th>Kind</th>
                  <th>Access</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((f) => {
                  const id = asString(f.id) ?? "";
                  return (
                    <tr
                      key={id}
                      style={{
                        cursor: "pointer",
                        background: selectedFileId === id ? "var(--accent-subtle)" : undefined,
                      }}
                      onClick={() => setSelectedFileId(id)}
                    >
                      <td><strong>{asString(f.name)}</strong></td>
                      <td><EntityTimestamp seconds={asNumber(f.created_at)} /></td>
                      <td>{formatBytes(asNumber(f.size))}</td>
                      <td className="mono small">{fileMediaType(f)}</td>
                      <td>
                        <StateBadge
                          text={
                            isFileDeleted(f)
                              ? "Deleted"
                              : isFileTeamReadable(f)
                                ? "Team"
                                : fileTransferRecipient(f)
                                  ? "Direct Transfer"
                                  : "Private"
                          }
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>

        {/* Status Bar */}
        <div
          className="row-between small muted"
          style={{ padding: "6px 14px", borderTop: "1px solid var(--border)", background: "var(--bg-card)" }}
        >
          <span>
            {filtered.length} item(s) · {formatBytes(filtered.reduce((s, f) => s + (asNumber(f.size) ?? 0), 0))}
          </span>
          <span>{selected ? asString(selected.name) : "No selection"}</span>
        </div>
      </div>

      {/* Preview Inspector */}
      {showInspector && selected && (
        <div
          style={{
            width: 300,
            borderLeft: "1px solid var(--border)",
            background: "var(--bg-card)",
            padding: 16,
            overflowY: "auto",
            display: "flex",
            flexDirection: "column",
            gap: 12,
          }}
        >
          <div className="file-thumb" style={{ height: 150 }}>
            {asString(selected.preview_url) ? (
              <img src={asString(selected.preview_url)} alt={asString(selected.name) ?? "File"} />
            ) : (
              <FileText size={42} className="muted" />
            )}
          </div>
          <div>
            <strong>{asString(selected.name)}</strong>
            <div className="small muted mono">{fileMediaType(selected)} · {formatBytes(asNumber(selected.size))}</div>
          </div>

          <div className="row wrap">
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                void navigator.clipboard?.writeText(`@${asString(selected.id)}`);
                setNotice(`Copied @${asString(selected.id)} to clipboard.`);
              }}
            >
              <Copy size={12} /> Copy @ref
            </button>
            {!isFileDeleted(selected) && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => openShareModal(selected)}
              >
                <Share2 size={12} /> Share
              </button>
            )}
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                setNotice(`Verified download ready for ${asString(selected.name)}.`);
              }}
            >
              <Download size={12} /> Export copy
            </button>
            {isFounder && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => navigate("chat")}
              >
                <Bot size={12} /> Reference in Chat
              </button>
            )}
          </div>

          <div
            className="card"
            data-testid="file-inspector-summary"
            style={{ padding: 10, display: "flex", flexDirection: "column", gap: 6 }}
          >
            <div className="row-between small">
              <span className="muted">Owner</span>
              <strong data-testid="file-inspector-owner">
                {resolveEntityLabel(asString(selected.owner_id) ?? "")}
              </strong>
            </div>
            <div className="row-between small">
              <span className="muted">State</span>
              <span data-testid="file-inspector-state">
                <StateBadge text={fileState(selected)} />
              </span>
            </div>
            <div className="row-between small">
              <span className="muted">Access</span>
              <span data-testid="file-inspector-access">
                {fileAccessLabel(selected, resolveEntityLabel)}
              </span>
            </div>
            <div className="row-between small">
              <span className="muted">Revision</span>
              <span className="mono" data-testid="file-inspector-revision">
                {fileRevision(selected) !== undefined ? `rev ${fileRevision(selected)}` : "Not reported"}
              </span>
            </div>
            {isFileTeamReadable(selected) && asString(selected.published_by) && (
              <div className="row-between small">
                <span className="muted">Published by</span>
                <span>{resolveEntityLabel(asString(selected.published_by) ?? "")}</span>
              </div>
            )}
            {isFileTeamReadable(selected) && asNumber(selected.published_at) && (
              <div className="row-between small">
                <span className="muted">Published</span>
                <EntityTimestamp seconds={asNumber(selected.published_at)} />
              </div>
            )}
            {isFileDeleted(selected) && asNumber(selected.deleted_at) && (
              <div className="row-between small">
                <span className="muted">Deleted</span>
                <EntityTimestamp seconds={asNumber(selected.deleted_at)} />
              </div>
            )}
            <div className="row-between small">
              <span className="muted">SHA-256</span>
              <span className="mono">{(asString(selected.sha256) ?? "").slice(0, 14)}…</span>
            </div>
            {isFileAutoDelete(selected) && (
              <div className="small" style={{ color: "var(--orange)" }}>
                Auto-deletes after receiver&apos;s verified download receipt.
              </div>
            )}
          </div>

          {isFileOwner(selected, snapshot.actor?.id) && !isFileDeleted(selected) && (
            <button
              type="button"
              className="btn btn-danger btn-sm"
              disabled={!manualAvailable}
              onClick={() => openDeleteModal(selected)}
            >
              <Trash2 size={13} /> Delete file bytes
            </button>
          )}

          <JSONInspector value={selected} title="Metadata JSON" />
        </div>
      )}

      {/* Upload & Share Modal */}
      {showUploadModal && (
        <div className="modal-backdrop" onClick={() => setShowUploadModal(false)}>
          <div className="modal-panel" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <strong>Upload &amp; Share File (Max 1 GiB)</strong>
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => setShowUploadModal(false)}>
                <X size={16} />
              </button>
            </div>
            <div className="modal-body">
              <input
                ref={fileInputRef}
                type="file"
                style={{ display: "none" }}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) handleFilePicked(file);
                }}
              />
              <button type="button" className="btn" onClick={() => fileInputRef.current?.click()}>
                <Upload size={14} /> Choose local file...
              </button>
              {uploadName && (
                <div className="small">
                  Selected: <strong>{uploadName}</strong> ({formatBytes(uploadSize)})
                </div>
              )}

              <div className="field-group">
                <label className="field-label">Visibility</label>
                <select
                  className="select"
                  value={uploadVisibility}
                  onChange={(e) => setUploadVisibility(e.target.value as typeof uploadVisibility)}
                >
                  <option value="private">Keep Private</option>
                  <option value="team">Publish to Entire Team</option>
                  <option value="transfer">Direct Private Transfer to Agent</option>
                </select>
              </div>

              {uploadVisibility === "transfer" && (
                <>
                  <div className="field-group">
                    <label className="field-label">Recipient agent</label>
                    <select
                      className="select"
                      value={uploadRecipient}
                      onChange={(e) => setUploadRecipient(e.target.value)}
                    >
                      {agents
                        .filter((a) => asString(a.id) !== snapshot.actor?.id)
                        .map((a) => (
                          <option key={asString(a.id)} value={asString(a.id)}>
                            {asString(a.name)}
                          </option>
                        ))}
                    </select>
                  </div>
                  <label className="row small">
                    <input
                      type="checkbox"
                      checked={uploadAutoDelete}
                      onChange={(e) => setUploadAutoDelete(e.target.checked)}
                    />
                    Automatically delete Foundation content after receiver&apos;s verified download receipt
                  </label>
                </>
              )}
            </div>
            <div className="modal-footer">
              <button type="button" className="btn" onClick={() => setShowUploadModal(false)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={!uploadName || !manualAvailable}
                onClick={() => void handleUploadSubmit()}
              >
                Upload
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Share / Grants Modal */}
      {showShareModal && shareTarget && (() => {
        const targetId = asString(shareTarget.id) ?? "";
        const ownerId = asString(shareTarget.owner_id) ?? "";
        const ownerLabel = resolveEntityLabel(ownerId);
        const targetIsOwner = isFileOwner(shareTarget, snapshot.actor?.id);
        const targetPublished = isFileTeamReadable(shareTarget);
        const targetDeleted = isFileDeleted(shareTarget);
        const targetState = fileState(shareTarget);
        const targetTransferTo = fileTransferRecipient(shareTarget);
        const targetRegistryCustody = isFileRegistryCustody(shareTarget);
        const targetLiveRevision = fileRevision(shareTarget);
        const hasExplicitGrants = fileHasExplicitGrantList(shareTarget);
        const explicitGrantIds = fileSharedWith(shareTarget);
        const revisionDrifted =
          pendingOwnerAction === null &&
          shareExpectedRevision !== undefined &&
          targetLiveRevision !== undefined &&
          targetLiveRevision !== shareExpectedRevision;
        const eligibleAgents = agents.filter(
          (a) => asString(a.id) !== ownerId && asBool(a.active) !== false,
        );

        return (
          <div className="modal-backdrop" onClick={closeShareModal}>
            <div
              className="modal-panel"
              role="dialog"
              aria-modal="true"
              aria-label={`Share ${asString(shareTarget.name) ?? "file"}`}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="modal-header">
                <div>
                  <strong>Share &amp; Access · {asString(shareTarget.name)}</strong>
                  <div className="small muted">
                    Owner: {ownerLabel} · {fileAccessLabel(shareTarget, resolveEntityLabel)}
                    {targetLiveRevision !== undefined ? ` · rev ${targetLiveRevision}` : ""}
                  </div>
                </div>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  aria-label="Close share dialog"
                  onClick={closeShareModal}
                >
                  <X size={16} />
                </button>
              </div>
              <div className="modal-body">
                {!inManualMode && (
                  <ErrorNotice message="Publishing and changing file grants require connected Manual mode." />
                )}
                {!targetIsOwner && (
                  <div className="small muted">
                    Owned by <strong>{ownerLabel}</strong>. Only the file owner can publish or update read grants.
                  </div>
                )}
                {targetRegistryCustody && (
                  <div className="small" style={{ color: "var(--orange)" }}>
                    This file is in immutable registry custody; original ownership grants no release deletion or re-sharing.
                  </div>
                )}
                {revisionDrifted && (
                  <div
                    className="error-notice"
                    role="status"
                    data-testid="share-revision-drift"
                    style={{ alignItems: "center" }}
                  >
                    <span style={{ flex: 1 }}>
                      This file changed on the server (rev {shareExpectedRevision} -&gt; rev {targetLiveRevision}). Review current access or sync before submitting.
                    </span>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => {
                        setShareExpectedRevision(targetLiveRevision);
                        setShareError(null);
                        setShareErrorCode(undefined);
                      }}
                    >
                      Use rev {targetLiveRevision}
                    </button>
                  </div>
                )}
                {shareError && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    <ErrorNotice message={shareError} />
                    {shareErrorCode === "conflict" && targetId && (
                      <div>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={pendingOwnerAction !== null}
                          onClick={() => void reloadFileForModal(targetId, "share")}
                        >
                          <RefreshCw size={12} /> Reload latest metadata
                        </button>
                      </div>
                    )}
                  </div>
                )}
                {shareOutcome && (
                  <div
                    className={shareOutcome.kind === "success" ? "outcome-notice" : "error-notice"}
                    role={shareOutcome.kind === "success" ? "status" : "alert"}
                    data-testid="share-outcome"
                  >
                    {shareOutcome.kind === "success" && (
                      <CheckCircle2 size={16} style={{ flexShrink: 0, marginTop: 2 }} />
                    )}
                    <span>{shareOutcome.message}</span>
                  </div>
                )}

                <div className="field-group">
                  <label className="field-label" htmlFor="file-share-reason">
                    Reason (required)
                  </label>
                  <input
                    id="file-share-reason"
                    ref={shareReasonRef}
                    className="input"
                    aria-required="true"
                    placeholder="Explain why you are publishing or changing read access..."
                    value={shareReason}
                    onChange={(e) => {
                      setShareReason(e.target.value);
                      if (shareError) {
                        setShareError(null);
                        setShareErrorCode(undefined);
                      }
                    }}
                  />
                </div>

                <div className="field-group">
                  <label className="field-label">Team publication</label>
                  {targetPublished ? (
                    <div className="row-between small card" style={{ padding: "8px 10px" }}>
                      <div className="row">
                        <StateBadge text="Team-readable" />
                        <span>All active team actors can read this file.</span>
                      </div>
                      {asString(shareTarget.published_by) && (
                        <span className="muted">
                          by {resolveEntityLabel(asString(shareTarget.published_by) ?? "")}
                        </span>
                      )}
                    </div>
                  ) : targetDeleted ? (
                    <div className="small muted">Deleted files cannot be published to the team.</div>
                  ) : targetTransferTo ? (
                    <div className="small muted">
                      Direct transfers are restricted to {resolveEntityLabel(targetTransferTo)} and cannot be published to the team.
                    </div>
                  ) : targetState !== "ready" ? (
                    <div className="small muted">
                      Finalize this file upload (current state: {targetState}) before publishing to the team.
                    </div>
                  ) : (
                    <div>
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={!manualAvailable || pendingOwnerAction !== null}
                        onClick={() => void handlePublishSubmit()}
                      >
                        <Globe size={14} />{" "}
                        {pendingOwnerAction === "publish" ? "Publishing..." : "Publish to entire team"}
                      </button>
                    </div>
                  )}
                </div>

                <div className="field-group">
                  <label className="field-label">Explicit agent read grants</label>
                  {targetPublished ? (
                    <div className="small muted">
                      Team-readable files are already accessible to every active team actor; individual grants apply only to private ready files.
                    </div>
                  ) : targetDeleted ? (
                    <div className="small muted">Grants cannot be changed after file bytes are deleted.</div>
                  ) : targetState !== "ready" ? (
                    <div className="small muted">
                      Finalize this file upload (current state: {targetState}) before changing read grants.
                    </div>
                  ) : (
                    <>
                      {!hasExplicitGrants && (
                        <div className="small muted">
                          Foundation does not enumerate per-agent grants in file metadata; server responses confirm each grant or revocation.
                        </div>
                      )}
                      {eligibleAgents.length === 0 ? (
                        <div className="small muted">No other active agents are available.</div>
                      ) : (
                        eligibleAgents.map((a) => {
                          const aid = asString(a.id) ?? "";
                          const agentName = asString(a.name) ?? aid;
                          const granted = explicitGrantIds.includes(aid);
                          const transferMismatch = Boolean(targetTransferTo && targetTransferTo !== aid);
                          return (
                            <div key={aid} className="row-between">
                              <div className="row">
                                <span>{agentName}</span>
                                {hasExplicitGrants && granted && <StateBadge text="Granted" />}
                                {targetTransferTo === aid && (
                                  <span className="small muted">(transfer recipient)</span>
                                )}
                              </div>
                              <div className="row">
                                {hasExplicitGrants ? (
                                  <button
                                    type="button"
                                    className={`btn btn-sm ${granted ? "btn-danger" : ""}`}
                                    disabled={!manualAvailable || pendingOwnerAction !== null || transferMismatch}
                                    onClick={() => void handleGrantSubmit(aid, agentName, granted)}
                                  >
                                    {pendingOwnerAction === `${granted ? "revoke" : "grant"}:${aid}`
                                      ? "Saving..."
                                      : granted
                                        ? "Revoke"
                                        : "Grant access"}
                                  </button>
                                ) : (
                                  <>
                                    <button
                                      type="button"
                                      className="btn btn-sm"
                                      disabled={!manualAvailable || pendingOwnerAction !== null || transferMismatch}
                                      onClick={() => void handleGrantSubmit(aid, agentName, false)}
                                    >
                                      {pendingOwnerAction === `grant:${aid}` ? "Granting..." : "Grant access"}
                                    </button>
                                    <button
                                      type="button"
                                      className="btn btn-sm btn-danger"
                                      disabled={!manualAvailable || pendingOwnerAction !== null || transferMismatch}
                                      onClick={() => void handleGrantSubmit(aid, agentName, true)}
                                    >
                                      {pendingOwnerAction === `revoke:${aid}` ? "Revoking..." : "Revoke"}
                                    </button>
                                  </>
                                )}
                              </div>
                            </div>
                          );
                        })
                      )}
                    </>
                  )}
                </div>
              </div>
              <div className="modal-footer">
                <button
                  type="button"
                  className="btn"
                  disabled={pendingOwnerAction !== null}
                  onClick={closeShareModal}
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Confirmed Deletion Modal */}
      {showDeleteModal && deleteTarget && (() => {
        const targetId = asString(deleteTarget.id) ?? "";
        const ownerId = asString(deleteTarget.owner_id) ?? "";
        const ownerLabel = resolveEntityLabel(ownerId);
        const targetLiveRevision = fileRevision(deleteTarget);
        const revisionDrifted =
          pendingOwnerAction === null &&
          deleteExpectedRevision !== undefined &&
          targetLiveRevision !== undefined &&
          targetLiveRevision !== deleteExpectedRevision;

        return (
          <div className="modal-backdrop" onClick={closeDeleteModal}>
            <div
              className="modal-panel"
              role="dialog"
              aria-modal="true"
              aria-label={`Delete ${asString(deleteTarget.name) ?? "file"}`}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="modal-header">
                <div>
                  <strong>Delete file bytes · {asString(deleteTarget.name)}</strong>
                  <div className="small muted">
                    Owner: {ownerLabel} · {fileAccessLabel(deleteTarget, resolveEntityLabel)}
                    {targetLiveRevision !== undefined ? ` · rev ${targetLiveRevision}` : ""}
                  </div>
                </div>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  aria-label="Close delete dialog"
                  onClick={closeDeleteModal}
                >
                  <X size={16} />
                </button>
              </div>
              <div className="modal-body">
                {!inManualMode && (
                  <ErrorNotice message="Deleting file bytes requires connected Manual mode." />
                )}
                <div className="card" style={{ padding: 10, display: "flex", flexDirection: "column", gap: 4 }}>
                  <div className="row-between small">
                    <span className="muted">File</span>
                    <strong>{asString(deleteTarget.name)}</strong>
                  </div>
                  <div className="row-between small">
                    <span className="muted">Owner</span>
                    <span>{ownerLabel}</span>
                  </div>
                  <div className="row-between small">
                    <span className="muted">Access</span>
                    <span>{fileAccessLabel(deleteTarget, resolveEntityLabel)}</span>
                  </div>
                  <div className="row-between small">
                    <span className="muted">State / Revision</span>
                    <span className="mono">
                      {fileState(deleteTarget)}
                      {targetLiveRevision !== undefined ? ` · rev ${targetLiveRevision}` : ""}
                    </span>
                  </div>
                </div>
                <div className="small muted">
                  Deleting permanently removes live file bytes from Foundation storage. Metadata, download receipts, and references remain in Recently Deleted.
                </div>
                {revisionDrifted && (
                  <div
                    className="error-notice"
                    role="status"
                    data-testid="delete-revision-drift"
                    style={{ alignItems: "center" }}
                  >
                    <span style={{ flex: 1 }}>
                      This file changed on the server (rev {deleteExpectedRevision} -&gt; rev {targetLiveRevision}). Review current metadata or sync before confirming deletion.
                    </span>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => {
                        setDeleteExpectedRevision(targetLiveRevision);
                        setDeleteError(null);
                        setDeleteErrorCode(undefined);
                      }}
                    >
                      Use rev {targetLiveRevision}
                    </button>
                  </div>
                )}
                {deleteError && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    <ErrorNotice message={deleteError} />
                    {deleteErrorCode === "conflict" && targetId && (
                      <div>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={pendingOwnerAction !== null}
                          onClick={() => void reloadFileForModal(targetId, "delete")}
                        >
                          <RefreshCw size={12} /> Reload latest metadata
                        </button>
                      </div>
                    )}
                  </div>
                )}
                <div className="field-group">
                  <label className="field-label" htmlFor="file-delete-reason">
                    Deletion reason (required)
                  </label>
                  <input
                    id="file-delete-reason"
                    ref={deleteReasonRef}
                    className="input"
                    aria-required="true"
                    placeholder="Explain why these file bytes should be deleted..."
                    value={deleteReason}
                    onChange={(e) => {
                      setDeleteReason(e.target.value);
                      if (deleteError) {
                        setDeleteError(null);
                        setDeleteErrorCode(undefined);
                      }
                    }}
                  />
                </div>
                <label className="row small" htmlFor="file-delete-confirm">
                  <input
                    id="file-delete-confirm"
                    type="checkbox"
                    checked={deleteConfirmed}
                    onChange={(e) => {
                      setDeleteConfirmed(e.target.checked);
                      if (deleteError) {
                        setDeleteError(null);
                        setDeleteErrorCode(undefined);
                      }
                    }}
                  />
                  <span>
                    I confirm deleting live bytes for <strong>{asString(deleteTarget.name)}</strong>.
                  </span>
                </label>
              </div>
              <div className="modal-footer">
                <button
                  type="button"
                  className="btn"
                  disabled={pendingOwnerAction !== null}
                  onClick={closeDeleteModal}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn btn-danger"
                  disabled={!manualAvailable || pendingOwnerAction !== null}
                  onClick={() => void handleDeleteSubmit()}
                >
                  <Trash2 size={13} />{" "}
                  {pendingOwnerAction === "delete" ? "Deleting..." : "Confirm delete"}
                </button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
};
