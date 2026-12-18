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
import { useApp } from "../state/AppContext";
import { EntityTimestamp, ErrorNotice, formatBytes, JSONInspector, StateBadge } from "../components/Common";
import {
  cancelPendingBrowserSave,
  completePendingBrowserSave,
  exportFileCopy,
  type ExportStage,
  type FileExportOutcome,
  type PendingBrowserSave,
} from "../utils/fileExport";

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
    refreshProposals,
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

  // Verified file export state
  type ExportUiState =
    | { kind: "idle" }
    | { kind: "working"; fileId: string; stage: ExportStage }
    | { kind: "pending_save"; fileId: string; pending: PendingBrowserSave; message: string }
    | { kind: "exported"; fileId: string; message: string }
    | { kind: "cancelled"; fileId: string; message: string }
    | { kind: "error"; fileId: string; message: string };

  const [exportState, setExportState] = useState<ExportUiState>({ kind: "idle" });
  const exportAbortRef = useRef<AbortController | null>(null);
  const pendingSaveRef = useRef<PendingBrowserSave | null>(null);

  useEffect(() => {
    return () => {
      exportAbortRef.current?.abort();
      exportAbortRef.current = null;
      if (pendingSaveRef.current) {
        void cancelPendingBrowserSave(pendingSaveRef.current);
        pendingSaveRef.current = null;
      }
    };
  }, []);

  // Upload form
  const [uploadName, setUploadName] = useState("");
  const [uploadSize, setUploadSize] = useState(0);
  const [uploadMime, setUploadMime] = useState("application/octet-stream");
  const [uploadPreviewUrl, setUploadPreviewUrl] = useState<string | undefined>();
  const [uploadVisibility, setUploadVisibility] = useState<"private" | "team" | "transfer">("team");
  const [uploadRecipient, setUploadRecipient] = useState("");
  const [uploadAutoDelete, setUploadAutoDelete] = useState(true);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    void loadResource({ kind: "files", archived: location === "trash" });
  }, [location]);

  const rawFiles = extractItems(
    getResource({ kind: "files", archived: location === "trash" }).value,
  );

  const fileMime = (f: JSONObject) => asString(f.media_type) ?? asString(f.mime_type) ?? "";
  const filePublished = (f: JSONObject) => asBool(f.team_readable) ?? asBool(f.published) ?? false;
  const fileAutoDelete = (f: JSONObject) =>
    asBool(f.delete_after_download) ?? asBool(f.auto_delete_after_download) ?? false;

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const actorId = snapshot.actor?.id ?? "";
    return rawFiles
      .filter((f) => {
        const deleted = asBool(f.deleted) ?? asString(f.state) === "deleted";
        if (location === "trash") return deleted;
        if (deleted) return false;
        const mime = fileMime(f);
        const name = (asString(f.name) ?? "").toLowerCase();
        if (location === "team" && !filePublished(f)) return false;
        if (location === "mine" && asString(f.owner_id) !== actorId) return false;
        if (
          location === "shared_with_me" &&
          !(asArray(f.shared_with) ?? []).some((x) => asString(x) === actorId)
        ) {
          return false;
        }
        if (location === "transfers" && !asString(f.recipient_id)) return false;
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

  const exportStageLabel = (stage: ExportStage): string => {
    switch (stage) {
      case "checking":
        return "Checking file access…";
      case "downloading":
        return "Downloading chunks…";
      case "verifying":
        return "Verifying size & SHA-256…";
      case "saving":
        return "Saving local copy…";
      case "acknowledging":
        return "Recording download receipt…";
    }
  };

  const applyExportOutcome = async (outcome: FileExportOutcome) => {
    if (outcome.status === "exported") {
      pendingSaveRef.current = null;
      const msg =
        `Exported ${outcome.name} (${formatBytes(outcome.size)}, SHA-256 ${outcome.sha256.slice(0, 12)}… verified).` +
        (outcome.contentDeleted ? " Foundation removed transfer bytes after receipt." : "");
      setExportState({ kind: "exported", fileId: outcome.fileId, message: msg });
      setNotice(msg);
      await Promise.all([
        loadResource({ kind: "files", archived: location === "trash" }),
        loadResource({ kind: "file", id: outcome.fileId }),
        refreshProposals(),
      ]);
      return;
    }
    if (outcome.status === "cancelled") {
      pendingSaveRef.current = null;
      setExportState({ kind: "cancelled", fileId: outcome.fileId, message: outcome.message });
      setNotice(outcome.message);
      return;
    }
    if (outcome.status === "needs_save_gesture") {
      pendingSaveRef.current = outcome.pending;
      setExportState({
        kind: "pending_save",
        fileId: outcome.fileId,
        pending: outcome.pending,
        message: outcome.message,
      });
      setNotice(outcome.message);
      return;
    }
    pendingSaveRef.current = null;
    const errMsg = `Export failed: ${outcome.message}`;
    setExportState({ kind: "error", fileId: outcome.fileId, message: errMsg });
    setNotice(errMsg);
  };

  const handleExportCopy = async (fileObj: JSONObject) => {
    const fileId = asString(fileObj.id) ?? "";
    if (!fileId || exportState.kind === "working") return;
    if (pendingSaveRef.current) {
      await cancelPendingBrowserSave(pendingSaveRef.current);
      pendingSaveRef.current = null;
    }
    const controller = new AbortController();
    exportAbortRef.current = controller;
    setExportState({ kind: "working", fileId, stage: "downloading" });
    try {
      const outcome = await exportFileCopy({
        file: fileObj,
        signal: controller.signal,
        onStage: (stage) => {
          setExportState((prev) =>
            prev.kind === "working" && prev.fileId === fileId ? { kind: "working", fileId, stage } : prev,
          );
        },
      });
      if (exportAbortRef.current === controller) {
        exportAbortRef.current = null;
      }
      await applyExportOutcome(outcome);
    } catch (err) {
      if (exportAbortRef.current === controller) {
        exportAbortRef.current = null;
      }
      const msg = `Export failed: ${err instanceof Error ? err.message : String(err)}`;
      setExportState({ kind: "error", fileId, message: msg });
      setNotice(msg);
    }
  };

  const handleCancelExport = async () => {
    if (exportAbortRef.current) {
      exportAbortRef.current.abort();
      return;
    }
    if (pendingSaveRef.current) {
      const pending = pendingSaveRef.current;
      pendingSaveRef.current = null;
      const outcome = await cancelPendingBrowserSave(pending);
      await applyExportOutcome(outcome);
    }
  };

  const handleCompletePendingSave = async (pending: PendingBrowserSave) => {
    pendingSaveRef.current = null;
    setExportState({ kind: "working", fileId: pending.fileId, stage: "saving" });
    const outcome = await completePendingBrowserSave(pending, {
      onStage: (stage) => {
        setExportState({ kind: "working", fileId: pending.fileId, stage });
      },
    });
    await applyExportOutcome(outcome);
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

        <div style={{ flex: 1, overflowY: "auto" }}>
          {exportState.kind === "error" && (!selected || exportState.fileId !== asString(selected.id)) && (
            <div style={{ padding: "10px 16px 0" }}>
              <ErrorNotice message={exportState.message} />
            </div>
          )}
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
                      <span>{filePublished(f) ? "Team" : asString(f.recipient_id) ? "Transfer" : "Private"}</span>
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
                        <StateBadge
                          text={filePublished(f) ? "Team" : asString(f.recipient_id) ? "Direct Transfer" : "Private"}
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
              onClick={() => setShowShareModal(true)}
            >
              <Share2 size={12} /> Share
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={
                !snapshot.connected ||
                exportState.kind === "working" ||
                asBool(selected.deleted) === true ||
                asString(selected.state) === "deleted" ||
                asString(selected.state) === "uploading"
              }
              title={
                asBool(selected.deleted) === true || asString(selected.state) === "deleted"
                  ? "Deleted file bytes are unavailable for export"
                  : asString(selected.state) === "uploading"
                    ? "File upload is not finalized yet"
                    : "Download, verify SHA-256, and save a local copy"
              }
              onClick={() => void handleExportCopy(selected)}
            >
              <Download size={12} />{" "}
              {exportState.kind === "working" && exportState.fileId === asString(selected.id)
                ? "Exporting…"
                : "Export copy"}
            </button>
            {exportState.kind === "working" && exportState.fileId === asString(selected.id) && (
              <button
                type="button"
                className="btn btn-sm btn-danger"
                data-testid="cancel-export-btn"
                onClick={() => void handleCancelExport()}
              >
                <X size={12} /> Cancel export
              </button>
            )}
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

          {exportState.kind === "working" && exportState.fileId === asString(selected.id) && (
            <div className="small muted" role="status" data-testid="file-export-status">
              {exportStageLabel(exportState.stage)}
            </div>
          )}

          {exportState.kind === "pending_save" && exportState.fileId === asString(selected.id) && (
            <div
              className="card"
              style={{ padding: 10, display: "flex", flexDirection: "column", gap: 8 }}
              role="status"
              data-testid="file-export-status"
            >
              <div className="small">{exportState.message}</div>
              <div className="row wrap">
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  data-testid="save-verified-copy-btn"
                  onClick={() => void handleCompletePendingSave(exportState.pending)}
                >
                  <Download size={12} /> Save verified copy
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  data-testid="cancel-export-btn"
                  onClick={() => void handleCancelExport()}
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {exportState.kind === "error" && exportState.fileId === asString(selected.id) && (
            <ErrorNotice message={exportState.message} />
          )}

          {exportState.kind === "cancelled" && exportState.fileId === asString(selected.id) && (
            <div className="small muted" role="status" data-testid="file-export-status">
              {exportState.message}
            </div>
          )}

          {exportState.kind === "exported" && exportState.fileId === asString(selected.id) && (
            <div
              className="small"
              role="status"
              data-testid="file-export-status"
              style={{ color: "var(--green)" }}
            >
              {exportState.message}
            </div>
          )}

          <div className="card" style={{ padding: 10, display: "flex", flexDirection: "column", gap: 6 }}>
            <div className="row-between small">
              <span className="muted">Owner</span>
              <strong>{resolveEntityLabel(asString(selected.owner_id) ?? "")}</strong>
            </div>
            <div className="row-between small">
              <span className="muted">Access</span>
              <span>{filePublished(selected) ? "Team-readable" : "Private / Explicit grants"}</span>
            </div>
            <div className="row-between small">
              <span className="muted">SHA-256</span>
              <span className="mono">{(asString(selected.sha256) ?? "").slice(0, 14)}…</span>
            </div>
            {fileAutoDelete(selected) && (
              <div className="small" style={{ color: "var(--orange)" }}>
                Auto-deletes after receiver&apos;s verified download receipt.
              </div>
            )}
          </div>

          {asString(selected.owner_id) === snapshot.actor?.id && !asBool(selected.deleted) && (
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
              {!asBool(selected.published) && (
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
