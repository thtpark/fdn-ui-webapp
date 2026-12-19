import React, { useEffect, useMemo, useRef, useState } from "react";
import { Megaphone, RefreshCw, X } from "lucide-react";
import type { AnnouncementRequest, JSONObject, JSONValue, ReadQuery } from "@shared/types";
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
  actorId: string;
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

function maxPositiveInt(...values: Array<number | undefined>): number | undefined {
  let best: number | undefined;
  for (const value of values) {
    if (value !== undefined && Number.isInteger(value) && value > 0) {
      best = best === undefined ? value : Math.max(best, value);
    }
  }
  return best;
}

export function resolveKnownProjectEpoch(
  projectId: string,
  projects: JSONObject[],
  projectResourceValue?: JSONValue,
): number | undefined {
  if (!projectId) return undefined;
  let best: number | undefined;
  const consider = (candidate: JSONObject | undefined) => {
    if (!candidate) return;
    const id = asString(candidate.id);
    if (id && id !== projectId) return;
    const epoch = asNumber(candidate.epoch);
    best = maxPositiveInt(best, epoch);
  };
  for (const project of projects) {
    if (asString(project.id) === projectId) {
      consider(project);
    }
  }
  const detailObj = asObject(projectResourceValue);
  if (detailObj) {
    consider(asObject(detailObj.project) ?? detailObj);
  }
  return best;
}

export function parseReviewedAnnouncementAudience(
  data: JSONValue | undefined,
  warnings: string[],
  expectedActorId: string,
  expectedScope: "global" | "project",
  expectedProjectId: string,
  minProjectEpoch?: number,
):
  | { ok: true; audience: ReviewedAnnouncementAudience }
  | { ok: false; message: string; errorCode?: string } {
  const normalizedExpectedActorId = expectedActorId.trim();
  if (!normalizedExpectedActorId) {
    return {
      ok: false,
      message: "Active identity binding is unavailable to verify the audience preview.",
    };
  }

  const obj = asObject(data);
  if (!obj) {
    return { ok: false, message: "Audience preview returned an invalid response." };
  }

  const responseActorId = asString(obj.actor_id)?.trim() ?? "";
  if (!responseActorId) {
    return { ok: false, message: "Audience preview response did not include an actor ID." };
  }
  if (responseActorId !== normalizedExpectedActorId) {
    return {
      ok: false,
      message: "Audience preview response was generated for a different actor.",
      errorCode: "conflict",
    };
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
    if (
      minProjectEpoch !== undefined &&
      Number.isInteger(minProjectEpoch) &&
      minProjectEpoch > 0 &&
      rawEpoch < minProjectEpoch
    ) {
      return {
        ok: false,
        message: `Audience preview returned stale project epoch ${rawEpoch} (current known epoch is ${minProjectEpoch}).`,
        errorCode: "conflict",
      };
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
    if (id === normalizedExpectedActorId) {
      return {
        ok: false,
        message: "Audience preview unexpectedly included the active actor as a recipient.",
      };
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
      actorId: responseActorId,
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
  const {
    closeAnnouncement,
    executeMutation,
    manualAvailable,
    writing,
    snapshot,
    projects,
    getResource,
  } = useApp();
  const [kind, setKind] = useState<"request" | "notice" | "upgrade-request">("request");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [sendError, setSendError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  const [observedProjectEpochs, setObservedProjectEpochs] = useState<Record<string, number>>({});

  const boundActorId = snapshot.binding?.agent_id?.trim() ?? "";
  const snapshotActorId = snapshot.actor?.id?.trim() ?? "";
  const activeActorId =
    boundActorId && (!snapshotActorId || snapshotActorId === boundActorId) ? boundActorId : "";
  const bindingKey = snapshot.binding
    ? `${snapshot.binding.instance_id}:${snapshot.binding.agent_id}:${snapshot.binding.device_id}:${snapshot.binding.generation}`
    : "";
  const actorTargetKey = bindingKey || activeActorId;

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
  const activeTargetKey = buildTargetKey(actorTargetKey, activeScope, activeProjectId);
  const projectEpochKey =
    activeScope === "project" && activeProjectId
      ? `${snapshot.binding?.instance_id ?? ""}|${activeProjectId}`
      : "";
  const activeProjectResource =
    activeScope === "project" && activeProjectId
      ? getResource({ kind: "project", id: activeProjectId }).value
      : undefined;
  const knownProjectEpoch = useMemo(
    () =>
      activeScope === "project"
        ? resolveKnownProjectEpoch(activeProjectId, projects, activeProjectResource)
        : undefined,
    [activeScope, activeProjectId, projects, activeProjectResource],
  );
  const effectiveKnownProjectEpoch =
    activeScope === "project"
      ? maxPositiveInt(
          knownProjectEpoch,
          projectEpochKey ? observedProjectEpochs[projectEpochKey] : undefined,
        )
      : undefined;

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
  const knownProjectEpochRef = useRef<number | undefined>(effectiveKnownProjectEpoch);
  knownProjectEpochRef.current = effectiveKnownProjectEpoch;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    sentRef.current = false;
  }, [request.id]);

  useEffect(() => {
    if (!projectEpochKey || knownProjectEpoch === undefined) return;
    setObservedProjectEpochs((prev) => {
      const existing = prev[projectEpochKey] ?? 0;
      return knownProjectEpoch > existing
        ? { ...prev, [projectEpochKey]: knownProjectEpoch }
        : prev;
    });
  }, [projectEpochKey, knownProjectEpoch]);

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
    if (!activeActorId) {
      setPreview({
        status: "error",
        targetKey: activeTargetKey,
        scope: activeScope,
        projectId: activeProjectId,
        message: !boundActorId
          ? "Active identity binding is unavailable to verify the audience preview."
          : "Active actor does not match the current identity binding.",
      });
      return () => {
        cancelled = true;
        requestSeqRef.current += 1;
        controller.abort();
      };
    }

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
          activeActorId,
          activeScope,
          activeProjectId,
          activeScope === "project" ? knownProjectEpochRef.current : undefined,
        );
        if (!parsed.ok) {
          setPreview({
            status: "error",
            targetKey: activeTargetKey,
            scope: activeScope,
            projectId: activeProjectId,
            message: parsed.message,
            errorCode: parsed.errorCode,
          });
          return;
        }
        if (activeScope === "project" && projectEpochKey) {
          const observedEpoch = parsed.audience.projectEpoch;
          setObservedProjectEpochs((prev) => {
            const existing = prev[projectEpochKey] ?? 0;
            return observedEpoch > existing ? { ...prev, [projectEpochKey]: observedEpoch } : prev;
          });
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
  }, [
    activeTargetKey,
    activeActorId,
    boundActorId,
    activeScope,
    activeProjectId,
    projectEpochKey,
    request.id,
    reloadToken,
  ]);

  useEffect(() => {
    if (preview.targetKey !== activeTargetKey) return;
    if (preview.status !== "empty" && preview.status !== "populated") return;
    if (preview.audience.actorId !== activeActorId) {
      setPreview({
        status: "error",
        targetKey: activeTargetKey,
        scope: activeScope,
        projectId: activeProjectId,
        message: "Audience preview response was generated for a different actor.",
        errorCode: "conflict",
      });
      return;
    }
    if (
      activeScope === "project" &&
      effectiveKnownProjectEpoch !== undefined &&
      preview.audience.projectEpoch < effectiveKnownProjectEpoch
    ) {
      setPreview({
        status: "error",
        targetKey: activeTargetKey,
        scope: activeScope,
        projectId: activeProjectId,
        message: `Project epoch advanced from ${preview.audience.projectEpoch} to ${effectiveKnownProjectEpoch}; retry preview to review the current audience.`,
        errorCode: "conflict",
      });
    }
  }, [preview, activeTargetKey, activeActorId, activeScope, activeProjectId, effectiveKnownProjectEpoch]);

  const effectivePreview: AnnouncementPreviewState = (() => {
    if (!activeActorId) {
      return {
        status: "error",
        targetKey: activeTargetKey,
        scope: activeScope,
        projectId: activeProjectId,
        message: !boundActorId
          ? "Active identity binding is unavailable to verify the audience preview."
          : "Active actor does not match the current identity binding.",
      };
    }
    if (activeScope === "project" && !activeProjectId) {
      return {
        status: "error",
        targetKey: activeTargetKey,
        scope: activeScope,
        projectId: activeProjectId,
        message: "Choose a valid project to preview its announcement audience.",
      };
    }
    if (preview.targetKey !== activeTargetKey) {
      return {
        status: "loading",
        targetKey: activeTargetKey,
        scope: activeScope,
        projectId: activeProjectId,
      };
    }
    if (preview.status === "empty" || preview.status === "populated") {
      if (preview.audience.actorId !== activeActorId) {
        return {
          status: "error",
          targetKey: activeTargetKey,
          scope: activeScope,
          projectId: activeProjectId,
          message: "Audience preview response was generated for a different actor.",
          errorCode: "conflict",
        };
      }
      if (
        activeScope === "project" &&
        effectiveKnownProjectEpoch !== undefined &&
        preview.audience.projectEpoch < effectiveKnownProjectEpoch
      ) {
        return {
          status: "error",
          targetKey: activeTargetKey,
          scope: activeScope,
          projectId: activeProjectId,
          message: `Project epoch advanced from ${preview.audience.projectEpoch} to ${effectiveKnownProjectEpoch}; retry preview to review the current audience.`,
          errorCode: "conflict",
        };
      }
    }
    return preview;
  })();

  const manualModeReady =
    snapshot.connected &&
    snapshot.actor?.active === true &&
    snapshot.actor?.mode === "manual";
  const busy = sending || writing;
  const canSend =
    manualAvailable &&
    manualModeReady &&
    Boolean(activeActorId) &&
    !busy &&
    effectivePreview.status === "populated" &&
    effectivePreview.audience.actorId === activeActorId &&
    effectivePreview.audience.recipients.length > 0 &&
    (effectivePreview.audience.scope !== "project" ||
      effectiveKnownProjectEpoch === undefined ||
      effectivePreview.audience.projectEpoch >= effectiveKnownProjectEpoch);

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
      targetKey: buildTargetKey(actorTargetKey, "project", nextProjectId),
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
    if (
      sendingRef.current ||
      sentRef.current ||
      writing ||
      !manualAvailable ||
      !manualModeReady ||
      !activeActorId
    ) {
      return;
    }
    if (
      effectivePreview.status !== "populated" ||
      effectivePreview.audience.actorId !== activeActorId ||
      effectivePreview.audience.recipients.length === 0
    ) {
      return;
    }
    const latestKnownEpoch = knownProjectEpochRef.current;
    if (
      effectivePreview.audience.scope === "project" &&
      latestKnownEpoch !== undefined &&
      effectivePreview.audience.projectEpoch < latestKnownEpoch
    ) {
      setPreview({
        status: "error",
        targetKey: effectivePreview.targetKey,
        scope: effectivePreview.audience.scope,
        projectId: effectivePreview.audience.projectId,
        message: `Project epoch advanced from ${effectivePreview.audience.projectEpoch} to ${latestKnownEpoch}; retry preview to review the current audience.`,
        errorCode: "conflict",
      });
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
