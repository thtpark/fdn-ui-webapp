import React, { useEffect, useRef, useState } from "react";
import { Megaphone, RefreshCw, X } from "lucide-react";
import type { AnnouncementRequest } from "@shared/types";
import { asArray, asNumber, asObject, asString } from "@shared/types";
import { getAnnouncementAuthority } from "@shared/announcementAuthority";
import { getManualWriteEligibility } from "@shared/writePolicy";
import { useApp } from "../state/AppContext";
import { ErrorNotice, StateBadge } from "./Common";

const UPGRADE_TEMPLATE = `Please prepare for a Foundation software upgrade:
1. Verify clean local workspace state and current installed vs running versions.
2. Do not bypass native receiver policies or auto-rotate keys.
3. Reply in your private thread once readiness checks are complete.`;

export const AnnouncementModal: React.FC<{ request: AnnouncementRequest }> = ({ request }) => {
  const { closeAnnouncement, getResource, loadResource, executeMutation, projects, snapshot, writing } =
    useApp();
  const [kind, setKind] = useState<"request" | "notice" | "upgrade-request">("request");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const submittingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const writeEligibility = getManualWriteEligibility(snapshot, {
    actionLabel: "Sending announcements",
  });

  const projectsState = getResource({ kind: "projects" });
  const projectSingleState =
    request.scope === "project" && request.projectId
      ? getResource({ kind: "project", id: request.projectId })
      : undefined;
  const targetProject =
    request.scope === "project" && request.projectId
      ? (() => {
          const fromList = projects.find((project) => asString(project.id) === request.projectId);
          const fromSingle = asObject(projectSingleState?.value);
          if (fromSingle && fromList) {
            return (projectSingleState?.loadedAt ?? 0) >= (projectsState.loadedAt ?? 0)
              ? fromSingle
              : fromList;
          }
          return fromSingle ?? fromList;
        })()
      : undefined;
  const projectsLoaded =
    projectsState.loadedAt !== undefined ||
    (request.scope === "project" && projectSingleState?.loadedAt !== undefined);
  const authority = getAnnouncementAuthority(snapshot.actor, projects, {
    scope: request.scope,
    project: targetProject,
    projectId: request.projectId,
    projectsLoaded,
  });
  const authorityBlocked = snapshot.connected && authority.known && !authority.authorized;

  const audienceQuery = {
    kind: "announcementAudience" as const,
    scope: request.scope,
    project: request.projectId,
  };
  const audienceState = getResource(audienceQuery);
  const audienceFailure = snapshot.connected ? audienceState.failure : undefined;
  const authorityReason =
    authorityBlocked && snapshot.actor?.active ? authority.reason : undefined;
  const primaryAudienceError = audienceFailure ?? authorityReason;

  useEffect(() => {
    if (!snapshot.connected) {
      return;
    }
    void loadResource(audienceQuery).then((res) => {
      if (!mountedRef.current || !res.failure) return;
      void loadResource({ kind: "projects" });
      if (request.scope === "project" && request.projectId) {
        void loadResource({ kind: "project", id: request.projectId });
      }
    });
  }, [request.id, request.scope, request.projectId, snapshot.connected, snapshot.actor?.id]);

  const audienceObj =
    !authorityBlocked && !audienceFailure && !audienceState.loading
      ? asObject(audienceState.value)
      : undefined;
  const recipients = (asArray(audienceObj?.recipients) ?? [])
    .map((r) => {
      const ro = asObject(r);
      const id = asString(ro?.agent_id) ?? asString(ro?.id) ?? "";
      return {
        id,
        name: asString(ro?.name) ?? id,
      };
    })
    .filter((r) => r.id);
  const epoch = asNumber(audienceObj?.project_epoch) ?? asNumber(audienceObj?.epoch) ?? 0;
  const canSend =
    writeEligibility.eligible &&
    !authorityBlocked &&
    !audienceFailure &&
    !audienceState.loading &&
    !writing &&
    recipients.length > 0;

  const normalizeNotice = (text: string | undefined) =>
    text?.trim().toLowerCase().replace(/\.$/, "") ?? "";
  const showAudienceError =
    Boolean(primaryAudienceError) &&
    normalizeNotice(primaryAudienceError) !== normalizeNotice(writeEligibility.reason) &&
    normalizeNotice(primaryAudienceError) !== normalizeNotice(error ?? undefined);

  const handleRefreshAudience = () => {
    setError(null);
    void loadResource({ kind: "projects" });
    if (request.scope === "project" && request.projectId) {
      void loadResource({ kind: "project", id: request.projectId });
    }
    void loadResource(audienceQuery);
  };

  const handleKindChange = (next: "request" | "notice" | "upgrade-request") => {
    setKind(next);
    if (next === "upgrade-request" && !body.trim()) {
      setTitle("Foundation Software Upgrade Preparation");
      setBody(UPGRADE_TEMPLATE);
    }
  };

  const handleSend = async () => {
    if (!canSend || submittingRef.current) {
      return;
    }
    setError(null);
    if (!title.trim() || !body.trim()) {
      setError("Title and message body are required.");
      return;
    }
    submittingRef.current = true;
    try {
      const res = await executeMutation(
        {
          kind: "announcementSend",
          body: {
            scope: asString(audienceObj?.scope) ?? request.scope,
            project_id: asString(audienceObj?.project_id) ?? request.projectId ?? "",
            project_epoch: epoch,
            kind,
            title: title.trim(),
            body: body.trim(),
            recipient_ids: recipients.map((r) => r.id),
            attachment_ids: [],
          },
        },
        { refreshQueries: [{ kind: "inbox" }] },
      );
      if (!mountedRef.current) return;
      if (res.ok) closeAnnouncement();
      else if (!res.ignoredBusy) {
        setError(res.error ?? "Failed to send announcement.");
        if (res.code === "permission-denied") {
          void loadResource({ kind: "projects" });
          if (request.scope === "project" && request.projectId) {
            void loadResource({ kind: "project", id: request.projectId });
          }
        }
      }
    } finally {
      submittingRef.current = false;
    }
  };

  return (
    <div className="modal-backdrop" onClick={closeAnnouncement}>
      <div className="modal-panel" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div className="row">
            <Megaphone size={18} />
            <strong>
              {request.scope === "project"
                ? `Announce to project · ${request.projectName ?? request.projectId}`
                : "Announce to all active agents"}
            </strong>
          </div>
          <button type="button" className="btn btn-sm btn-ghost" onClick={closeAnnouncement}>
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          {!writeEligibility.eligible && writeEligibility.reason && (
            <ErrorNotice message={writeEligibility.reason} />
          )}
          {showAudienceError && primaryAudienceError && (
            <ErrorNotice message={primaryAudienceError} />
          )}
          {error && error !== writeEligibility.reason && <ErrorNotice message={error} />}

          <div className="card" style={{ padding: 12 }}>
            <div className="row-between">
              <span className="field-label">Reviewed Audience (Epoch {epoch})</span>
              <button
                type="button"
                className="btn btn-sm"
                disabled={!snapshot.connected || writing}
                onClick={handleRefreshAudience}
              >
                <RefreshCw size={12} /> Refresh audience
              </button>
            </div>
            <div className="row wrap" style={{ marginTop: 8 }}>
              {audienceState.loading ? (
                <span className="small muted">Loading audience preview...</span>
              ) : authorityBlocked || audienceFailure ? (
                <span className="small muted">Audience preview unavailable.</span>
              ) : recipients.length === 0 ? (
                <span className="small muted">No active recipients resolved.</span>
              ) : (
                recipients.map((r) => <StateBadge key={r.id} text={r.name} />)
              )}
            </div>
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
            <label className="field-label">Title</label>
            <input
              className="input"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Announcement title"
            />
          </div>

          <div className="field-group">
            <label className="field-label">Body (Markdown)</label>
            <textarea
              className="textarea"
              rows={6}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              placeholder="Write announcement details..."
            />
          </div>
        </div>

        <div className="modal-footer">
          <button type="button" className="btn" onClick={closeAnnouncement}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!canSend}
            aria-busy={writing || undefined}
            onClick={() => void handleSend()}
          >
            {writing ? "Sending..." : `Send to ${recipients.length} recipient(s)`}
          </button>
        </div>
      </div>
    </div>
  );
};
