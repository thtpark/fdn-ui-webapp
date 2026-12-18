import React, { useEffect, useMemo, useRef, useState } from "react";
import { Megaphone, RefreshCw, X } from "lucide-react";
import type { AnnouncementRequest, JSONValue, ReadQuery } from "@shared/types";
import { asArray, asBool, asNumber, asObject, asString } from "@shared/types";
import { ApiError, api } from "../api/client";
import { useApp } from "../state/AppContext";
import { ErrorNotice, StateBadge } from "./Common";

const UPGRADE_TEMPLATE = `Please prepare for a Foundation software upgrade:
1. Verify clean local workspace state and current installed vs running versions.
2. Do not bypass native receiver policies or auto-rotate keys.
3. Reply in your private thread once readiness checks are complete.`;

export interface ReviewedAnnouncementRecipient {
  id: string;
  name: string;
}

export interface ReviewedAnnouncementAudience {
  scope: "global" | "project";
  projectId: string;
  projectEpoch: number;
  recipients: ReviewedAnnouncementRecipient[];
  warnings: string[];
}

export type AnnouncementPreviewState =
  | {
      status: "loading";
      targetKey: string;
      scope: "global" | "project";
      projectId: string;
    }
  | {
      status: "error";
      targetKey: string;
      scope: "global" | "project";
      projectId: string;
      message: string;
      statusCode?: number;
      errorCode?: string;
    }
  | {
      status: "empty";
      targetKey: string;
      audience: ReviewedAnnouncementAudience;
    }
  | {
      status: "populated";
      targetKey: string;
      audience: ReviewedAnnouncementAudience;
    };

export function parseReviewedAnnouncementAudience(
  data: JSONValue | undefined,
  warnings: string[],
  expectedScope: "global" | "project",
  expectedProjectId: string,
): { ok: true; audience: ReviewedAnnouncementAudience } | { ok: false; message: string } {
  const obj = asObject(data);
  if (!obj) {
    return { ok: false, message: "Audience preview returned an invalid response." };
  }

  const responseScope = asString(obj.scope);
  if (responseScope !== expectedScope) {
    return { ok: false, message: "Audience preview response did not match the requested scope." };
  }

  const responseProjectId = asString(obj.project_id) ?? "";
  if (expectedScope === "project") {
    if (!expectedProjectId || responseProjectId !== expectedProjectId) {
      return { ok: false, message: "Audience preview response did not match the selected project." };
    }
  } else if (responseProjectId !== "") {
    return { ok: false, message: "Global audience preview unexpectedly returned a project ID." };
  }

  const rawEpoch = asNumber(obj.project_epoch) ?? asNumber(obj.epoch);
  let projectEpoch = 0;
  if (expectedScope === "project") {
    if (rawEpoch === undefined || !Number.isInteger(rawEpoch) || rawEpoch <= 0) {
      return { ok: false, message: "Audience preview returned an invalid project epoch." };
    }
    projectEpoch = rawEpoch;
  } else {
    const resolved = rawEpoch ?? 0;
    if (!Number.isInteger(resolved) || resolved !== 0) {
      return { ok: false, message: "Global audience preview returned a non-zero project epoch." };
    }
    projectEpoch = 0;
  }

  const rawRecipients = asArray(obj.recipients);
  if (rawRecipients === undefined) {
    return { ok: false, message: "Audience preview did not include a recipient list." };
  }

  const seen = new Set<string>();
  const recipients: ReviewedAnnouncementRecipient[] = [];
  for (const item of rawRecipients) {
    const ro = asObject(item);
    const id = asString(ro?.agent_id) ?? asString(ro?.id) ?? "";
    if (!id || seen.has(id)) {
      return { ok: false, message: "Audience preview returned malformed or duplicate recipients." };
    }
    seen.add(id);
    recipients.push({
      id,
      name: asString(ro?.name) || id,
    });
  }

  return {
    ok: true,
    audience: {
      scope: expectedScope,
      projectId: expectedScope === "project" ? expectedProjectId : "",
      projectEpoch,
      recipients,
      warnings,
    },
  };
}

export function formatAnnouncementPreviewError(
  state: Extract<AnnouncementPreviewState, { status: "error" }>,
): string {
  if (state.statusCode === 403) {
    return `Audience preview failed (HTTP 403): ${state.message}`;
  }
  if (state.statusCode && state.statusCode >= 400) {
    return `Audience preview failed (HTTP ${state.statusCode}): ${state.message}`;
  }
  if (state.errorCode === "permission-denied") {
    return `Audience preview failed (permission denied): ${state.message}`;
  }
  return `Audience preview failed: ${state.message}`;
}

function buildTargetKey(
  actorKey: string,
  scope: "global" | "project",
  projectId: string,
): string {
  return `${actorKey}|${scope}|${scope === "project" ? projectId : ""}`;
}

export const AnnouncementModal: React.FC<{ request: AnnouncementRequest }> = ({ request }) => {
  const { closeAnnouncement, executeMutation, manualAvailable, writing, snapshot, projects } =
    useApp();
  const [kind, setKind] = useState<"request" | "notice" | "upgrade-request">("request");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [sendError, setSendError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);

  const actorKey = snapshot.binding?.agent_id ?? snapshot.actor?.id ?? "";
  const requestKey = `${request.id}:${request.scope}:${request.projectId ?? ""}`;
  const [projectSelection, setProjectSelection] = useState<{
    requestKey: string;
    projectId: string;
  }>({
    requestKey,
    projectId: request.projectId ?? "",
  });

  const activeScope = request.scope;
  const activeProjectId =
    activeScope === "project"
      ? projectSelection.requestKey === requestKey
        ? projectSelection.projectId
        : (request.projectId ?? "")
      : "";
  const activeTargetKey = buildTargetKey(actorKey, activeScope, activeProjectId);

  const [preview, setPreview] = useState<AnnouncementPreviewState>(() => ({
    status: "loading",
    targetKey: activeTargetKey,
    scope: activeScope,
    projectId: activeProjectId,
  }));

  const requestSeqRef = useRef(0);
  const sendingRef = useRef(false);
  const sentRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    sentRef.current = false;
  }, [request.id]);

  const projectOptions = useMemo(() => {
    const list: Array<{ id: string; name: string }> = [];
    const seen = new Set<string>();
    for (const p of projects) {
      const id = asString(p.id);
      if (!id || seen.has(id) || asBool(p.archived)) continue;
      seen.add(id);
      list.push({ id, name: asString(p.name) ?? id });
    }
    if (activeScope === "project" && request.projectId && !seen.has(request.projectId)) {
      list.unshift({
        id: request.projectId,
        name: request.projectName ?? request.projectId,
      });
    }
    if (activeScope === "project" && activeProjectId && !list.some((p) => p.id === activeProjectId)) {
      list.unshift({
        id: activeProjectId,
        name: activeProjectId,
      });
    }
    return list;
  }, [projects, activeScope, request.projectId, request.projectName, activeProjectId]);

  const activeProjectName =
    projectOptions.find((p) => p.id === activeProjectId)?.name ??
    (activeProjectId === request.projectId ? request.projectName : undefined) ??
    activeProjectId;

  useEffect(() => {
    let cancelled = false;
    const seq = ++requestSeqRef.current;
    const controller = new AbortController();

    setSendError(null);
    if (activeScope === "project" && !activeProjectId) {
      setPreview({
        status: "error",
        targetKey: activeTargetKey,
        scope: activeScope,
        projectId: activeProjectId,
        message: "Choose a valid project to preview its announcement audience.",
      });
      return () => {
        cancelled = true;
        requestSeqRef.current += 1;
        controller.abort();
      };
    }

    setPreview({
      status: "loading",
      targetKey: activeTargetKey,
      scope: activeScope,
      projectId: activeProjectId,
    });

    const query: ReadQuery =
      activeScope === "project"
        ? { kind: "announcementAudience", scope: "project", project: activeProjectId }
        : { kind: "announcementAudience", scope: "global" };

    void (async () => {
      try {
        const res = await api.query(query, { signal: controller.signal });
        if (cancelled || requestSeqRef.current !== seq || !mountedRef.current) return;
        const parsed = parseReviewedAnnouncementAudience(
          res.response?.data,
          res.response?.warnings ?? [],
          activeScope,
          activeProjectId,
        );
        if (!parsed.ok) {
          setPreview({
            status: "error",
            targetKey: activeTargetKey,
            scope: activeScope,
            projectId: activeProjectId,
            message: parsed.message,
          });
          return;
        }
        setPreview({
          status: parsed.audience.recipients.length === 0 ? "empty" : "populated",
          targetKey: activeTargetKey,
          audience: parsed.audience,
        });
      } catch (err) {
        if (
          cancelled ||
          controller.signal.aborted ||
          requestSeqRef.current !== seq ||
          !mountedRef.current
        ) {
          return;
        }
        const statusCode = err instanceof ApiError ? err.status : undefined;
        const errorCode = err instanceof ApiError ? err.code : undefined;
        const message = err instanceof Error ? err.message : String(err);
        setPreview({
          status: "error",
          targetKey: activeTargetKey,
          scope: activeScope,
          projectId: activeProjectId,
          message,
          statusCode,
          errorCode,
        });
      }
    })();

    return () => {
      cancelled = true;
      requestSeqRef.current += 1;
      controller.abort();
    };
  }, [activeTargetKey, activeScope, activeProjectId, request.id, reloadToken]);

  const effectivePreview: AnnouncementPreviewState =
    preview.targetKey === activeTargetKey
      ? preview
      : {
          status: "loading",
          targetKey: activeTargetKey,
          scope: activeScope,
          projectId: activeProjectId,
        };

  const manualModeReady =
    snapshot.connected &&
    snapshot.actor?.active === true &&
    snapshot.actor?.mode === "manual";
  const busy = sending || writing;
  const canSend =
    manualAvailable &&
    manualModeReady &&
    !busy &&
    effectivePreview.status === "populated" &&
    effectivePreview.audience.recipients.length > 0;

  const handleClose = () => {
    if (sendingRef.current || writing) return;
    closeAnnouncement();
  };

  const handleRetry = () => {
    if (sendingRef.current || writing) return;
    setSendError(null);
    setPreview({
      status: "loading",
      targetKey: activeTargetKey,
      scope: activeScope,
      projectId: activeProjectId,
    });
    setReloadToken((n) => n + 1);
  };

  const handleProjectChange = (nextProjectId: string) => {
    if (sendingRef.current || writing || nextProjectId === activeProjectId) return;
    setSendError(null);
    setProjectSelection({ requestKey, projectId: nextProjectId });
    setPreview({
      status: "loading",
      targetKey: buildTargetKey(actorKey, "project", nextProjectId),
      scope: "project",
      projectId: nextProjectId,
    });
  };

  const handleKindChange = (next: "request" | "notice" | "upgrade-request") => {
    setKind(next);
    if (next === "upgrade-request" && !body.trim()) {
      setTitle("Foundation Software Upgrade Preparation");
      setBody(UPGRADE_TEMPLATE);
    }
  };

  const handleSend = async () => {
    if (sendingRef.current || sentRef.current || writing || !manualAvailable || !manualModeReady) {
      return;
    }
    if (
      effectivePreview.status !== "populated" ||
      effectivePreview.audience.recipients.length === 0
    ) {
      return;
    }
    setSendError(null);
    if (!title.trim() || !body.trim()) {
      setSendError("Title and message body are required.");
      return;
    }

    const sendAudience = effectivePreview.audience;
    const sendTargetKey = effectivePreview.targetKey;
    sendingRef.current = true;
    setSending(true);
    try {
      const res = await executeMutation(
        {
          kind: "announcementSend",
          body: {
            scope: sendAudience.scope,
            project_id: sendAudience.scope === "project" ? sendAudience.projectId : "",
            project_epoch: sendAudience.scope === "project" ? sendAudience.projectEpoch : 0,
            kind,
            title: title.trim(),
            body: body.trim(),
            recipient_ids: sendAudience.recipients.map((r) => r.id),
            attachment_ids: [],
          },
        },
        { refreshQueries: [{ kind: "inbox" }] },
      );
      if (!mountedRef.current) return;
      if (res.ok) {
        sentRef.current = true;
        closeAnnouncement();
      } else {
        const msg = res.error ?? "Failed to send announcement.";
        if (res.code === "conflict") {
          setPreview({
            status: "error",
            targetKey: sendTargetKey,
            scope: sendAudience.scope,
            projectId: sendAudience.projectId,
            message: msg,
            errorCode: "conflict",
          });
        } else {
          setSendError(msg);
        }
      }
    } finally {
      sendingRef.current = false;
      if (mountedRef.current) {
        setSending(false);
      }
    }
  };

  const audienceHeading =
    effectivePreview.status === "loading"
      ? "Audience preview"
      : effectivePreview.status === "error"
        ? "Audience preview failed"
        : effectivePreview.audience.scope === "project"
          ? `Reviewed Audience (Epoch ${effectivePreview.audience.projectEpoch})`
          : "Reviewed Audience (Global)";

  const sendButtonLabel = busy
    ? "Sending..."
    : effectivePreview.status === "populated"
      ? `Send to ${effectivePreview.audience.recipients.length} ${
          effectivePreview.audience.recipients.length === 1 ? "recipient" : "recipients"
        }`
      : "Send announcement";

  return (
    <div className="modal-backdrop" onClick={handleClose}>
      <div className="modal-panel" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div className="row">
            <Megaphone size={18} />
            <strong>
              {activeScope === "project"
                ? `Announce to project · ${activeProjectName}`
                : "Announce to all active agents"}
            </strong>
          </div>
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            aria-label="Close announcement modal"
            disabled={busy}
            onClick={handleClose}
          >
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          {!manualModeReady && (
            <ErrorNotice message="Sending announcements requires connected Manual mode." />
          )}
          {sendError && <ErrorNotice message={sendError} />}

          {activeScope === "project" && projectOptions.length > 0 && (
            <div className="field-group">
              <label className="field-label" htmlFor="announcement-project-select">
                Project
              </label>
              <select
                id="announcement-project-select"
                className="select"
                value={activeProjectId}
                disabled={busy}
                onChange={(e) => handleProjectChange(e.target.value)}
              >
                {projectOptions.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div
            className="card"
            style={{ padding: 12 }}
            data-testid="announcement-audience-card"
            data-preview-status={effectivePreview.status}
          >
            <div className="row-between">
              <span className="field-label">{audienceHeading}</span>
              <button
                type="button"
                className="btn btn-sm"
                disabled={busy || effectivePreview.status === "loading"}
                onClick={handleRetry}
              >
                <RefreshCw size={12} />{" "}
                {effectivePreview.status === "loading"
                  ? "Loading..."
                  : effectivePreview.status === "error"
                    ? "Retry preview"
                    : "Refresh audience"}
              </button>
            </div>

            {effectivePreview.status === "loading" && (
              <div className="row wrap" style={{ marginTop: 8 }} role="status">
                <span className="small muted">Loading audience preview...</span>
              </div>
            )}

            {effectivePreview.status === "error" && (
              <div style={{ marginTop: 8 }}>
                <ErrorNotice message={formatAnnouncementPreviewError(effectivePreview)} />
              </div>
            )}

            {effectivePreview.status === "empty" && (
              <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 6 }}>
                {effectivePreview.audience.warnings.map((w, idx) => (
                  <div key={idx} className="small" style={{ color: "var(--orange)" }}>
                    {w}
                  </div>
                ))}
                <span className="small muted">No active recipients resolved.</span>
              </div>
            )}

            {effectivePreview.status === "populated" && (
              <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 6 }}>
                {effectivePreview.audience.warnings.map((w, idx) => (
                  <div key={idx} className="small" style={{ color: "var(--orange)" }}>
                    {w}
                  </div>
                ))}
                <div className="row wrap">
                  {effectivePreview.audience.recipients.map((r) => (
                    <StateBadge key={r.id} text={r.name} />
                  ))}
                </div>
              </div>
            )}
          </div>

          <div className="field-group">
            <label className="field-label">Announcement Kind</label>
            <div className="segmented">
              <button
                type="button"
                className={kind === "request" ? "active" : ""}
                onClick={() => handleKindChange("request")}
              >
                Action request
              </button>
              <button
                type="button"
                className={kind === "notice" ? "active" : ""}
                onClick={() => handleKindChange("notice")}
              >
                Informational notice
              </button>
              <button
                type="button"
                className={kind === "upgrade-request" ? "active" : ""}
                onClick={() => handleKindChange("upgrade-request")}
              >
                Upgrade request
              </button>
            </div>
            <span className="small muted">
              {kind === "request"
                ? "Uses autonomous direct-message/Adhoc controller with independent private result threads."
                : kind === "notice"
                  ? "Informational notice requesting no automatic response."
                  : "Provides an actionable upgrade preparation template; does not forge an installation permit."}
            </span>
          </div>

          <div className="field-group">
            <label className="field-label" htmlFor="announcement-title-input">
              Title
            </label>
            <input
              id="announcement-title-input"
              className="input"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Announcement title"
            />
          </div>

          <div className="field-group">
            <label className="field-label" htmlFor="announcement-body-input">
              Body (Markdown)
            </label>
            <textarea
              id="announcement-body-input"
              className="textarea"
              rows={6}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              placeholder="Write announcement details..."
            />
          </div>
        </div>

        <div className="modal-footer">
          <button type="button" className="btn" disabled={busy} onClick={handleClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!canSend}
            onClick={() => void handleSend()}
          >
            {sendButtonLabel}
          </button>
        </div>
      </div>
    </div>
  );
};
