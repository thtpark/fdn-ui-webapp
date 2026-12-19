import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Bot,
  Code,
  Copy,
  Download,
  FileText,
  Folder,
  Globe,
  Grid,
  Image as ImageIcon,
  List as ListIcon,
  Search,
  Send,
  Share2,
  Trash2,
  Upload,
  UserCheck,
  X,
} from "lucide-react";
import type { JSONObject } from "@shared/types";
import { asArray, asBool, asNumber, asString, extractItems } from "@shared/types";
import {
  canonicalizeMediaType,
  type FileUploadProgress,
  type FileUploadResumeState,
  type FileUploadVisibility,
} from "@shared/fileUpload";
import { useApp } from "../state/AppContext";
import {
  EntityTimestamp,
  ErrorNotice,
  formatBytes,
  JSONInspector,
  StateBadge,
} from "../components/Common";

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
    executeFileUpload,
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

  // Upload form
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploadVisibility, setUploadVisibility] = useState<FileUploadVisibility>("team");
  const [uploadRecipient, setUploadRecipient] = useState("");
  const [uploadAutoDelete, setUploadAutoDelete] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<FileUploadProgress | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadResume, setUploadResume] = useState<FileUploadResumeState | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const interruptedResumesRef = useRef<Map<string, FileUploadResumeState>>(new Map());

  const uploadName = uploadFile?.name ?? "";
  const uploadSize = uploadFile?.size ?? 0;
  const uploadMediaType = uploadFile ? canonicalizeMediaType(uploadFile.type) : "application/octet-stream";

  useEffect(() => {
    void loadResource({ kind: "files", archived: location === "trash" });
  }, [location]);

  const rawFiles = extractItems(
    getResource({ kind: "files", archived: location === "trash" }).value,
  );

  const fileMime = (f: JSONObject) => asString(f.media_type) ?? asString(f.mime_type) ?? "";
  const filePublished = (f: JSONObject) => asBool(f.team_readable) ?? asBool(f.published) ?? false;
  const fileTransferTo = (f: JSONObject) =>
    asString(f.transfer_to) || asString(f.recipient_id) || "";
  const fileState = (f: JSONObject) =>
    asString(f.state) ?? (asBool(f.deleted) ? "deleted" : "ready");
  const fileAutoDelete = (f: JSONObject) =>
    asBool(f.delete_after_download) ?? asBool(f.auto_delete_after_download) ?? false;

  const fileAccessLabel = (f: JSONObject, verbose = false): string => {
    const st = fileState(f);
    if (st === "uploading") {
      const uploaded = asNumber(f.uploaded_bytes) ?? 0;
      const total = asNumber(f.size) ?? 0;
      return verbose
        ? `Incomplete upload (${formatBytes(uploaded)} / ${formatBytes(total)})`
        : "Incomplete";
    }
    if (st === "deleted") return "Deleted";
    if (filePublished(f)) return verbose ? "Team-readable" : "Team";
    const transferTo = fileTransferTo(f);
    if (transferTo) {
      return verbose
        ? `Direct transfer to ${resolveEntityLabel(transferTo)}`
        : "Direct Transfer";
    }
    return verbose ? "Private / Explicit grants" : "Private";
  };

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const actorId = snapshot.actor?.id ?? "";
    return rawFiles
      .filter((f) => {
        const deleted = asBool(f.deleted) === true || fileState(f) === "deleted";
        if (location === "trash") return deleted;
        if (deleted) return false;
        const mime = fileMime(f);
        const name = (asString(f.name) ?? "").toLowerCase();
        if (location === "team" && (!filePublished(f) || fileState(f) !== "ready")) return false;
        if (location === "mine" && asString(f.owner_id) !== actorId) return false;
        if (
          location === "shared_with_me" &&
          !(asArray(f.shared_with) ?? []).some((x) => asString(x) === actorId)
        ) {
          return false;
        }
        if (location === "transfers" && !fileTransferTo(f)) return false;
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
          return fileMime(a).localeCompare(fileMime(b));
        }
        return (asNumber(b.created_at) ?? 0) - (asNumber(a.created_at) ?? 0);
      });
  }, [rawFiles, location, search, sortBy, snapshot.actor?.id]);

  useEffect(() => {
    if (!selectedFileId && filtered.length > 0) {
      setSelectedFileId(asString(filtered[0].id));
    }
  }, [selectedFileId, filtered, setSelectedFileId]);

  const selected = useMemo(
    () => filtered.find((f) => asString(f.id) === selectedFileId),
    [filtered, selectedFileId],
  );

  const uploadSelectionKey = (
    file: File | null,
    visibility: FileUploadVisibility,
    recipient: string,
    autoDelete: boolean,
  ): string | null => {
    if (!file) return null;
    const transferTo = visibility === "transfer" ? recipient.trim() : "";
    const del = visibility === "transfer" ? autoDelete : false;
    return JSON.stringify([
      snapshot.actor?.id ?? "",
      file.name,
      file.size,
      file.lastModified,
      canonicalizeMediaType(file.type),
      transferTo,
      del,
    ]);
  };

  const resolveResumeForSelection = (
    file: File | null,
    visibility: FileUploadVisibility,
    recipient: string,
    autoDelete: boolean,
  ): FileUploadResumeState | null => {
    const key = uploadSelectionKey(file, visibility, recipient, autoDelete);
    if (!key) return null;
    const saved = interruptedResumesRef.current.get(key) ?? null;
    if (!saved) return null;
    if (saved.fileId) {
      const existing = rawFiles.find((f) => asString(f.id) === saved.fileId);
      if (existing && fileState(existing) === "deleted") {
        interruptedResumesRef.current.delete(key);
        return null;
      }
    }
    return saved;
  };

  const resetUploadModalState = () => {
    setUploadFile(null);
    setUploadError(null);
    setUploadProgress(null);
    setUploadResume(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
  };

  const closeUploadModal = () => {
    if (uploading) return;
    setShowUploadModal(false);
    resetUploadModalState();
  };

  const handleFilePicked = (file: File) => {
    setUploadFile(file);
    setUploadError(null);
    setUploadProgress(null);
    setUploadResume(
      resolveResumeForSelection(file, uploadVisibility, uploadRecipient, uploadAutoDelete),
    );
  };

  const handleVisibilityChange = (next: FileUploadVisibility) => {
    setUploadVisibility(next);
    setUploadError(null);
    setUploadResume(resolveResumeForSelection(uploadFile, next, uploadRecipient, uploadAutoDelete));
  };

  const handleRecipientChange = (next: string) => {
    setUploadRecipient(next);
    setUploadError(null);
    setUploadResume(resolveResumeForSelection(uploadFile, uploadVisibility, next, uploadAutoDelete));
  };

  const handleAutoDeleteChange = (next: boolean) => {
    setUploadAutoDelete(next);
    setUploadError(null);
    setUploadResume(resolveResumeForSelection(uploadFile, uploadVisibility, uploadRecipient, next));
  };

  const handleUploadCancel = () => {
    uploadAbortRef.current?.abort();
  };

  const handleUploadSubmit = async () => {
    if (!uploadFile || uploading) return;
    setUploadError(null);
    setNotice(null);
    setUploading(true);
    const controller = new AbortController();
    uploadAbortRef.current = controller;
    const selectionKey = uploadSelectionKey(
      uploadFile,
      uploadVisibility,
      uploadRecipient,
      uploadAutoDelete,
    );
    const activeResume =
      uploadResume ??
      resolveResumeForSelection(uploadFile, uploadVisibility, uploadRecipient, uploadAutoDelete);

    try {
      const outcome = await executeFileUpload({
        file: uploadFile,
        visibility: uploadVisibility,
        recipientId: uploadVisibility === "transfer" ? uploadRecipient : undefined,
        autoDelete: uploadVisibility === "transfer" ? uploadAutoDelete : false,
        resumeState: activeResume,
        signal: controller.signal,
        onProgress: (p) => setUploadProgress(p),
      });

      if (outcome.ok) {
        if (selectionKey) {
          interruptedResumesRef.current.delete(selectionKey);
        }
        const finalizedId = asString(outcome.file.id);
        const finalizedName = asString(outcome.file.name) ?? uploadFile.name;
        const finalizedSize = asNumber(outcome.file.size) ?? uploadFile.size;
        if (finalizedId) {
          setSelectedFileId(finalizedId);
        }
        if (location === "trash") {
          setLocation("all");
        }
        setShowUploadModal(false);
        resetUploadModalState();
        const actualTeamReadable = asBool(outcome.file.team_readable) === true;
        const actualTransferTo = asString(outcome.file.transfer_to) ?? "";
        const visibilitySummary = actualTeamReadable
          ? "finalized and published to team"
          : actualTransferTo
            ? "finalized for direct transfer"
            : "finalized privately";
        setNotice(`Uploaded ${finalizedName} (${formatBytes(finalizedSize)}) — ${visibilitySummary}.`);
      } else {
        setUploadResume(outcome.resumeState);
        if (selectionKey) {
          if (outcome.resumeState) {
            interruptedResumesRef.current.set(selectionKey, outcome.resumeState);
          } else {
            interruptedResumesRef.current.delete(selectionKey);
          }
        }
        setUploadError(outcome.error);
      }
    } finally {
      uploadAbortRef.current = null;
      setUploading(false);
    }
  };

  const formatUploadProgressText = (p: FileUploadProgress): string => {
    if (p.stage === "hashing") {
      return `Calculating SHA-256 (${formatBytes(p.hashedBytes ?? 0)} / ${formatBytes(p.totalBytes)})…`;
    }
    if (p.stage === "begin") {
      return "Registering upload declaration…";
    }
    if (p.stage === "uploading") {
      const chunks = p.chunkCount ? `chunk ${p.chunkIndex ?? 0} / ${p.chunkCount} · ` : "";
      return `Uploading bytes (${chunks}${formatBytes(p.uploadedBytes)} / ${formatBytes(p.totalBytes)})…`;
    }
    if (p.stage === "finalizing") {
      return "Finalizing and verifying file digest…";
    }
    return "Publishing finalized file to team…";
  };

  const uploadProgressPercent = (() => {
    if (!uploadProgress) return 0;
    if (uploadProgress.stage === "finalizing") return 95;
    if (uploadProgress.stage === "publishing") return 98;
    if (uploadProgress.totalBytes <= 0) {
      return uploadProgress.stage === "begin" ? 20 : 100;
    }
    if (uploadProgress.stage === "hashing") {
      return Math.round(((uploadProgress.hashedBytes ?? 0) / uploadProgress.totalBytes) * 15);
    }
    return 15 + Math.round((uploadProgress.uploadedBytes / uploadProgress.totalBytes) * 75);
  })();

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
                const defaultRecipient =
                  asString(
                    agents.find(
                      (a) => asString(a.id) !== snapshot.actor?.id && asBool(a.active) !== false,
                    )?.id,
                  ) ??
                  asString(agents.find((a) => asString(a.id) !== snapshot.actor?.id)?.id) ??
                  "";
                setUploadRecipient(defaultRecipient);
                setUploadError(null);
                setUploadProgress(null);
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
                      <span>{fileAccessLabel(f)}</span>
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
                      <td className="mono small">{fileMime(f)}</td>
                      <td>
                        <StateBadge text={fileAccessLabel(f)} />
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
            <div className="small muted mono">{fileMime(selected)} · {formatBytes(asNumber(selected.size))}</div>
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
            <button
              type="button"
              className="btn btn-sm"
              disabled={fileState(selected) !== "ready"}
              onClick={() => setShowShareModal(true)}
            >
              <Share2 size={12} /> Share
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={fileState(selected) !== "ready"}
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

          <div className="card" style={{ padding: 10, display: "flex", flexDirection: "column", gap: 6 }}>
            <div className="row-between small">
              <span className="muted">State</span>
              <StateBadge text={fileState(selected)} />
            </div>
            <div className="row-between small">
              <span className="muted">Owner</span>
              <strong>{resolveEntityLabel(asString(selected.owner_id) ?? "")}</strong>
            </div>
            <div className="row-between small">
              <span className="muted">Access</span>
              <span>{fileAccessLabel(selected, true)}</span>
            </div>
            <div className="row-between small">
              <span className="muted">SHA-256</span>
              <span
                className="mono"
                title={asString(selected.sha256) ?? ""}
                data-testid="selected-file-sha256"
              >
                {(asString(selected.sha256) ?? "").slice(0, 14)}…
              </span>
            </div>
            {fileAutoDelete(selected) && (
              <div className="small" style={{ color: "var(--orange)" }}>
                Auto-deletes after receiver&apos;s verified download receipt.
              </div>
            )}
          </div>

          {asString(selected.owner_id) === snapshot.actor?.id &&
            !asBool(selected.deleted) &&
            fileState(selected) !== "deleted" && (
            <button
              type="button"
              className="btn btn-danger btn-sm"
              disabled={!manualAvailable}
              onClick={() =>
                void executeMutation(
                  { kind: "fileDelete", target: asString(selected.id) },
                  { refreshQueries: [{ kind: "files", archived: false }] },
                )
              }
            >
              <Trash2 size={13} /> Delete file bytes
            </button>
          )}

          <JSONInspector value={selected} title="Metadata JSON" />
        </div>
      )}

      {/* Upload & Share Modal */}
      {showUploadModal && (
        <div className="modal-backdrop" onClick={closeUploadModal}>
          <div className="modal-panel" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <strong>Upload &amp; Share File (Max 1 GiB)</strong>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                disabled={uploading}
                onClick={closeUploadModal}
              >
                <X size={16} />
              </button>
            </div>
            <div className="modal-body">
              <input
                ref={fileInputRef}
                type="file"
                aria-label="Choose local file"
                data-testid="file-upload-input"
                style={{ display: "none" }}
                disabled={uploading}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) handleFilePicked(file);
                }}
              />
              <button
                type="button"
                className="btn"
                disabled={uploading}
                onClick={() => fileInputRef.current?.click()}
              >
                <Upload size={14} /> Choose local file...
              </button>
              {uploadName && (
                <div className="small">
                  Selected: <strong>{uploadName}</strong> ({formatBytes(uploadSize)} ·{" "}
                  <span className="mono">{uploadMediaType}</span>)
                </div>
              )}

              <div className="field-group">
                <label className="field-label" htmlFor="upload-visibility-select">
                  Visibility
                </label>
                <select
                  id="upload-visibility-select"
                  className="select"
                  disabled={uploading}
                  value={uploadVisibility}
                  onChange={(e) =>
                    handleVisibilityChange(e.target.value as FileUploadVisibility)
                  }
                >
                  <option value="private">Keep Private</option>
                  <option value="team">Publish to Entire Team</option>
                  <option value="transfer">Direct Private Transfer to Agent</option>
                </select>
              </div>

              {uploadVisibility === "transfer" && (
                <>
                  <div className="field-group">
                    <label className="field-label" htmlFor="upload-recipient-select">
                      Recipient agent
                    </label>
                    <select
                      id="upload-recipient-select"
                      className="select"
                      disabled={uploading}
                      value={uploadRecipient}
                      onChange={(e) => handleRecipientChange(e.target.value)}
                    >
                      {agents
                        .filter((a) => asString(a.id) !== snapshot.actor?.id)
                        .map((a) => {
                          const aid = asString(a.id) ?? "";
                          const inactive = asBool(a.active) === false;
                          return (
                            <option key={aid} value={aid}>
                              {asString(a.name) ?? aid}
                              {inactive ? " (inactive)" : ""}
                            </option>
                          );
                        })}
                    </select>
                  </div>
                  <label className="row small">
                    <input
                      type="checkbox"
                      disabled={uploading}
                      checked={uploadAutoDelete}
                      onChange={(e) => handleAutoDeleteChange(e.target.checked)}
                    />
                    Automatically delete Foundation content after receiver&apos;s verified download receipt
                  </label>
                </>
              )}

              {uploading && uploadProgress && (
                <div
                  data-testid="file-upload-progress"
                  style={{ display: "flex", flexDirection: "column", gap: 6 }}
                >
                  <div className="row-between small muted">
                    <span>{formatUploadProgressText(uploadProgress)}</span>
                    <span>{uploadProgressPercent}%</span>
                  </div>
                  <div
                    style={{
                      height: 6,
                      borderRadius: 999,
                      background: "var(--bg-hover)",
                      overflow: "hidden",
                    }}
                  >
                    <div
                      style={{
                        width: `${uploadProgressPercent}%`,
                        height: "100%",
                        background: "var(--accent)",
                        transition: "width 120ms ease",
                      }}
                    />
                  </div>
                </div>
              )}

              {uploadError && (
                <div data-testid="file-upload-error">
                  <ErrorNotice message={uploadError} />
                </div>
              )}
            </div>
            <div className="modal-footer">
              {uploading ? (
                <button
                  type="button"
                  className="btn btn-danger"
                  data-testid="file-upload-cancel"
                  onClick={handleUploadCancel}
                >
                  Cancel upload
                </button>
              ) : (
                <button type="button" className="btn" onClick={closeUploadModal}>
                  Cancel
                </button>
              )}
              <button
                type="button"
                className="btn btn-primary"
                data-testid="file-upload-submit"
                disabled={
                  !uploadFile ||
                  uploading ||
                  !manualAvailable ||
                  (uploadVisibility === "transfer" && !uploadRecipient)
                }
                onClick={() => void handleUploadSubmit()}
              >
                {uploading ? "Uploading…" : uploadResume ? "Resume upload" : "Upload"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Share / Grants Modal */}
      {showShareModal && selected && (
        <div className="modal-backdrop" onClick={() => setShowShareModal(false)}>
          <div className="modal-panel" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <strong>Share · {asString(selected.name)}</strong>
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => setShowShareModal(false)}>
                <X size={16} />
              </button>
            </div>
            <div className="modal-body">
              {!filePublished(selected) && (
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={!manualAvailable}
                  onClick={() =>
                    void executeMutation(
                      { kind: "filePublish", target: asString(selected.id) },
                      { refreshQueries: [{ kind: "files", archived: false }] },
                    )
                  }
                >
                  <Globe size={14} /> Publish to entire team
                </button>
              )}
              <div className="field-group">
                <label className="field-label">Explicit agent read grants</label>
                {agents
                  .filter((a) => asString(a.id) !== asString(selected.owner_id))
                  .map((a) => {
                    const aid = asString(a.id) ?? "";
                    const granted = (asArray(selected.shared_with) ?? []).some(
                      (x) => asString(x) === aid,
                    );
                    return (
                      <div key={aid} className="row-between">
                        <span>{asString(a.name)}</span>
                        <button
                          type="button"
                          className={`btn btn-sm ${granted ? "btn-danger" : ""}`}
                          disabled={!manualAvailable}
                          onClick={() =>
                            void executeMutation(
                              {
                                kind: "fileGrant",
                                target: asString(selected.id),
                                body: { agent_id: aid, revoke: granted },
                              },
                              { refreshQueries: [{ kind: "files", archived: false }] },
                            )
                          }
                        >
                          {granted ? "Revoke" : "Grant access"}
                        </button>
                      </div>
                    );
                  })}
              </div>
            </div>
            <div className="modal-footer">
              <button type="button" className="btn" onClick={() => setShowShareModal(false)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
