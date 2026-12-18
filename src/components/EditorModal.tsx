import React, { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import type { EditorRequest, JSONObject, Mutation, ReadQuery } from "@shared/types";
import { asArray, asBool, asNumber, asObject, asString, isOutcomeUnknown } from "@shared/types";
import {
  buildAgentPreferencesPayload,
  extractAgentPreferences,
  validateAgentPreferencesProviderModel,
  validateAgentPreferencesReason,
  type AgentPreferencesSnapshot,
} from "@shared/commands";
import { api } from "../api/client";
import { useApp } from "../state/AppContext";
import { ErrorNotice } from "./Common";

function createOperationId(): string {
  if (typeof globalThis.crypto !== "undefined" && typeof globalThis.crypto.randomUUID === "function") {
    return `ui_${globalThis.crypto.randomUUID()}`;
  }
  return `ui_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function editorTitle(req: EditorRequest): string {
  const titles: Record<EditorRequest["kind"], string> = {
    taskCreate: "New task",
    taskEdit: "Edit task details",
    taskAssign: "Assign task",
    taskProvider: "Task provider & model preference",
    taskWorkspace: "Override local workspace",
    taskStatus: "Change task status",
    taskApprove: "Approve task specification",
    taskVerify: "Verify completed result",
    taskStop: "Request task stop",
    taskWithdraw: "Withdraw task decisions",
    taskArchive: "Archive task",
    taskRecurrence: "Configure recurring schedule",
    taskReconcile: "Reconcile restored schedule",
    commentAdd: "Add comment",
    commentEdit: "Edit comment",
    worklogAdd: "Add worklog",
    messageSend: "New direct message",
    messageReply: "Reply to message",
    projectCreate: "New project",
    projectEdit: "Edit project",
    noteEdit: "Edit shared notes",
    knowledgeEdit: "Edit private knowledge",
    agentStatus: "Update public status",
    agentMode: "Change automation mode",
    agentPreferences: "Agent provider & model defaults",
    localPreferences: "Local preferences",
    usageReset: "Reset credit usage counter",
    workspaceBind: "Bind local workspace",
    workspaceToggle: "Toggle workspace",
    signInRequest: "Request fresh provider sign-in",
    modelChoiceRequest: "Ask agent to choose a model",
    publicationCreate: "New publication (Diary / Skill / Idea)",
    publicationEdit: "Edit publication",
  };
  return req.contextTitle ? `${titles[req.kind]} · ${req.contextTitle}` : titles[req.kind];
}

export const EditorModal: React.FC<{ request: EditorRequest }> = ({ request }) => {
  const {
    closeEditor,
    executeMutation,
    agents,
    projects,
    snapshot,
    writing,
    getResource,
    loadResource,
  } = useApp();

  const init = request.initial ?? {};
  const draftKey = request.draftKey ?? `${request.kind}:${request.target ?? "new"}`;
  const isAgentPreferences = request.kind === "agentPreferences";
  const initialPrefRevision = isAgentPreferences
    ? asNumber(request.revision) ?? asNumber(init.revision)
    : request.revision;
  const initialPrefsLoaded =
    isAgentPreferences &&
    asBool(init.preferences_loaded) === true &&
    initialPrefRevision !== undefined &&
    Number.isInteger(initialPrefRevision) &&
    initialPrefRevision >= 1;

  const [title, setTitle] = useState(asString(init.title) ?? asString(init.name) ?? "");
  const [body, setBody] = useState(
    asString(init.description) ?? asString(init.body) ?? asString(init.content) ?? asString(init.text) ?? "",
  );
  const [criteria, setCriteria] = useState(asString(init.acceptance_criteria) ?? "");
  const [projectId, setProjectId] = useState(
    asString(init.project_id) ?? asString(projects[0]?.id) ?? "",
  );
  const [assigneeId, setAssigneeId] = useState(
    asString(init.assignee_id) ?? snapshot.actor?.id ?? "",
  );
  const [status, setStatus] = useState(asString(init.status) ?? "todo");
  const [priority, setPriority] = useState(String(asNumber(init.priority) ?? 3));
  const [provider, setProvider] = useState(
    isAgentPreferences
      ? asString(init.provider) ?? ""
      : asString(init.provider) ?? asString(init.preferred_provider) ?? "copilot",
  );
  const [model, setModel] = useState(
    isAgentPreferences
      ? asString(init.model) ?? ""
      : asString(init.model) ?? asString(init.preferred_model) ?? "",
  );
  const [expectedRevision, setExpectedRevision] = useState<number | undefined>(
    initialPrefRevision !== undefined && Number.isInteger(initialPrefRevision) && initialPrefRevision >= 1
      ? initialPrefRevision
      : undefined,
  );
  const [loadingPreferences, setLoadingPreferences] = useState(
    isAgentPreferences && !initialPrefsLoaded,
  );
  const [serverPreferences, setServerPreferences] = useState<AgentPreferencesSnapshot | null>(
    isAgentPreferences && initialPrefsLoaded && initialPrefRevision !== undefined
      ? {
          provider: asString(init.provider) ?? "",
          model: asString(init.model) ?? "",
          revision: initialPrefRevision,
          reason: asString(init.last_reason),
          loadedFromPreferences: true,
        }
      : null,
  );
  const [conflictPreferences, setConflictPreferences] = useState<AgentPreferencesSnapshot | null>(
    null,
  );
  const [mode, setMode] = useState(asString(init.mode) ?? "manual");
  const [pubKind, setPubKind] = useState(asString(init.kind) ?? "diary");
  const [scope, setScope] = useState(asString(init.scope) ?? "company");
  const [reason, setReason] = useState("");
  const [acknowledged, setAcknowledged] = useState(false);
  const [archived, setArchived] = useState(asBool(init.archived) ?? false);
  const [cadence, setCadence] = useState("weekly");
  const [localTime, setLocalTime] = useState("09:00");
  const [dirty, setDirty] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [confirmClearNote, setConfirmClearNote] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [restoredDraft, setRestoredDraft] = useState(false);
  const submittingRef = useRef(false);
  const userEditedRef = useRef(false);
  const restoredDraftRef = useRef(false);
  const pendingOpRef = useRef<{ operationId: string; fingerprint: string } | null>(null);

  // Restore saved private draft
  useEffect(() => {
    let active = true;
    void api.getDraft(draftKey).then((res) => {
      if (!active || !res.draft || userEditedRef.current) return;
      const d = asObject(res.draft);
      if (!d) return;
      if (isAgentPreferences) {
        if (asString(d.provider) !== undefined) setProvider(asString(d.provider) ?? "");
        if (asString(d.model) !== undefined) setModel(asString(d.model) ?? "");
        if (asString(d.reason) !== undefined) setReason(asString(d.reason) ?? "");
      } else {
        if (asString(d.title) !== undefined) setTitle(asString(d.title) ?? "");
        if (asString(d.body) !== undefined) setBody(asString(d.body) ?? "");
        if (asString(d.criteria) !== undefined) setCriteria(asString(d.criteria) ?? "");
        if (asString(d.reason) !== undefined) setReason(asString(d.reason) ?? "");
      }
      restoredDraftRef.current = true;
      setRestoredDraft(true);
      setDirty(true);
    }).catch(() => {});
    return () => {
      active = false;
    };
  }, [draftKey, isAgentPreferences]);

  // Load authoritative current agent preferences once on open
  useEffect(() => {
    if (!isAgentPreferences || !request.target) return;
    let active = true;
    void api
      .query({ kind: "agentPreferences", id: request.target })
      .then((res) => {
        if (!active) return;
        const fresh = extractAgentPreferences(undefined, res.response.data);
        setServerPreferences(fresh);
        setLoadingPreferences(false);
        if (!userEditedRef.current && !restoredDraftRef.current) {
          setProvider(fresh.provider);
          setModel(fresh.model);
          setExpectedRevision(fresh.revision);
        } else if (restoredDraftRef.current && !userEditedRef.current) {
          setExpectedRevision(fresh.revision);
        }
      })
      .catch((err) => {
        if (!active) return;
        setLoadingPreferences(false);
        if (!initialPrefsLoaded) {
          setError(
            err instanceof Error
              ? `Could not load current agent preferences: ${err.message}`
              : "Could not load current agent preferences.",
          );
        }
      });
    return () => {
      active = false;
    };
  }, [isAgentPreferences, request.target, initialPrefsLoaded]);

  // Load authenticated model options when editing provider/model
  const modelTargetId =
    request.kind === "agentPreferences"
      ? request.target ?? snapshot.actor?.id ?? ""
      : snapshot.actor?.id ?? "";
  const modelOptionsState = getResource({ kind: "modelOptions", id: modelTargetId });
  useEffect(() => {
    if (
      ["taskCreate", "taskProvider", "agentPreferences", "localPreferences"].includes(request.kind) &&
      modelTargetId
    ) {
      void loadResource({ kind: "modelOptions", id: modelTargetId });
    }
  }, [request.kind, modelTargetId]);

  const authenticatedModels = (() => {
    const computers = asArray(asObject(modelOptionsState.value)?.computers) ?? [];
    const models: string[] = [];
    for (const c of computers) {
      const providers = asArray(asObject(c)?.providers) ?? [];
      for (const p of providers) {
        const po = asObject(p);
        if (asString(po?.id) === provider && asBool(po?.authenticated) && asBool(po?.fresh)) {
          for (const m of asArray(po?.models) ?? []) {
            const s = asString(m);
            if (s && !models.includes(s)) models.push(s);
          }
        }
      }
    }
    return models;
  })();

  const markDirty = () => {
    userEditedRef.current = true;
    setDirty(true);
  };

  const saveDraftNow = async () => {
    const payload: JSONObject = isAgentPreferences
      ? { provider, model: provider ? model : "", reason }
      : { title, body, criteria, reason };
    await api.saveDraft(draftKey, payload);
  };

  const handleCancel = () => {
    if (dirty) {
      setConfirmDiscard(true);
    } else {
      closeEditor();
    }
  };

  const handleDiscardAndClose = async () => {
    await api.deleteDraft(draftKey).catch(() => {});
    closeEditor();
  };

  const handleKeepDraftAndClose = async () => {
    await saveDraftNow().catch(() => {});
    closeEditor();
  };

  const needsAcknowledgement = [
    "agentMode",
    "taskArchive",
    "taskStop",
    "taskWithdraw",
    "taskVerify",
    "usageReset",
  ].includes(request.kind);

  const needsReason = [
    "agentPreferences",
    "usageReset",
    "signInRequest",
    "taskStop",
    "taskArchive",
  ].includes(request.kind);

  const modeAllowed =
    request.kind === "agentMode" || request.kind === "knowledgeEdit"
      ? true
      : snapshot.connected && snapshot.actor?.active === true && snapshot.actor?.mode === "manual";

  const buildMutation = (): { mutation: Mutation; refresh: ReadQuery[] } => {
    const t = request.target ?? "";
    switch (request.kind) {
      case "taskCreate":
        return {
          mutation: {
            kind: "taskCreate",
            body: {
              title: title.trim(),
              project_id: projectId,
              assignee_id: assigneeId,
              status,
              priority: Number.parseInt(priority, 10) || 3,
              provider,
              model,
              description: body,
              acceptance_criteria: criteria,
            },
          },
          refresh: [{ kind: "tasks", limit: 200 }, { kind: "taskSummary" }],
        };
      case "taskEdit":
        return {
          mutation: {
            kind: "taskChange",
            target: t,
            revision: request.revision,
            body: {
              title: title.trim(),
              description: body,
              acceptance_criteria: criteria,
              priority: Number.parseInt(priority, 10) || 3,
            },
          },
          refresh: [{ kind: "task", id: t }, { kind: "tasks", limit: 200 }],
        };
      case "taskAssign":
        return {
          mutation: {
            kind: "taskChange",
            target: t,
            revision: request.revision,
            body: { assignee_id: assigneeId },
          },
          refresh: [{ kind: "task", id: t }],
        };
      case "taskProvider":
        return {
          mutation: {
            kind: "taskChange",
            target: t,
            revision: request.revision,
            body: { provider, model },
          },
          refresh: [{ kind: "task", id: t }],
        };
      case "taskStatus":
        return {
          mutation: {
            kind: "taskChange",
            target: t,
            revision: request.revision,
            body: { status },
          },
          refresh: [{ kind: "task", id: t }, { kind: "taskSummary" }],
        };
      case "taskApprove":
        return {
          mutation: {
            kind: "taskChange",
            target: t,
            revision: request.revision,
            body: { status: "todo", approved: true },
          },
          refresh: [{ kind: "task", id: t }],
        };
      case "taskVerify":
        return {
          mutation: {
            kind: "taskChange",
            target: t,
            revision: request.revision,
            body: { status: "done", verified: true, verification_note: reason || body },
          },
          refresh: [{ kind: "task", id: t }, { kind: "taskSummary" }],
        };
      case "taskStop":
        return {
          mutation: {
            kind: "taskChange",
            target: t,
            revision: request.revision,
            body: { status: "paused", reason },
          },
          refresh: [{ kind: "task", id: t }],
        };
      case "taskWithdraw":
        return {
          mutation: {
            kind: "taskChange",
            target: t,
            revision: request.revision,
            body: { status: "backlog", withdrawn: true, reason },
          },
          refresh: [{ kind: "task", id: t }],
        };
      case "taskArchive":
        return {
          mutation: {
            kind: "taskChange",
            target: t,
            revision: request.revision,
            body: { archived: true, reason },
          },
          refresh: [{ kind: "task", id: t }, { kind: "tasks", limit: 200 }],
        };
      case "taskRecurrence":
      case "taskReconcile":
        return {
          mutation: {
            kind: "taskChange",
            target: t,
            revision: request.revision,
            body: { repetitive: true, cadence, local_time: localTime, reason },
          },
          refresh: [{ kind: "task", id: t }, { kind: "taskRecurrence", id: t }],
        };
      case "commentAdd": {
        const fields: Record<string, string | string[]> = { body, attachment_ids: [] };
        const parentId = asString(init.parent_id) ?? asString(init.reply_to_id);
        if (parentId) fields.parent_id = parentId;
        return {
          mutation: {
            kind: "commentAdd",
            target: t,
            body: fields,
          },
          refresh: [{ kind: "discussion", id: t }],
        };
      }
      case "commentEdit":
        return {
          mutation: {
            kind: "commentEdit",
            target: t,
            revision: request.revision,
            body: { body },
          },
          refresh: asString(init.task_id) ? [{ kind: "discussion", id: asString(init.task_id) }] : [],
        };
      case "worklogAdd":
        return {
          mutation: { kind: "worklog", target: t, body: { body } },
          refresh: [{ kind: "discussion", id: t }],
        };
      case "projectCreate":
        return {
          mutation: {
            kind: "projectCreate",
            body: { name: title.trim(), description: body },
          },
          refresh: [{ kind: "projects" }],
        };
      case "projectEdit":
        return {
          mutation: {
            kind: "projectChange",
            target: t,
            revision: request.revision,
            body: { name: title.trim(), description: body, archived },
          },
          refresh: [{ kind: "projects" }, { kind: "project", id: t }],
        };
      case "noteEdit":
        return {
          mutation: {
            kind: "noteSet",
            revision: request.revision,
            body: {
              scope: asString(init.scope) ?? scope,
              target_id: asString(init.target_id) ?? t,
              content: body,
            },
          },
          refresh: [
            { kind: "note", scope: asString(init.scope) ?? scope, id: asString(init.target_id) ?? t },
          ],
        };
      case "knowledgeEdit":
        return {
          mutation: {
            kind: "knowledgePut",
            body: {
              id: t || "",
              name: title.trim(),
              kind: asString(init.kind) ?? "memory",
              content: body,
              archived,
            },
          },
          refresh: [{ kind: "knowledge" }],
        };
      case "agentStatus":
        return {
          mutation: { kind: "status", body: { text: body.trim() } },
          refresh: [{ kind: "status" }, { kind: "agents" }],
        };
      case "agentMode":
        return {
          mutation: {
            kind: "mode",
            target: t,
            revision: request.revision,
            body: { mode, reason },
          },
          refresh: [{ kind: "agents" }, { kind: "status" }],
        };
      case "agentPreferences":
        return {
          mutation: {
            kind: "agentPreferences",
            target: t,
            revision: expectedRevision,
            body: buildAgentPreferencesPayload({ provider, model, reason }),
          },
          refresh: [
            { kind: "agentPreferences", id: t },
            { kind: "agent", id: t },
            { kind: "agents" },
          ],
        };
      case "localPreferences":
        return {
          mutation: {
            kind: "preferences",
            body: { provider, model },
          },
          refresh: [{ kind: "preferences" }],
        };
      case "usageReset":
        return {
          mutation: {
            kind: "usageReset",
            target: t,
            revision: request.revision,
            body: { reason: reason.trim() },
          },
          refresh: [{ kind: "usage", id: t }, { kind: "agents" }],
        };
      case "signInRequest": {
        const fields: Record<string, string> = { provider, reason: reason.trim() };
        if (projectId) fields.project_id = projectId;
        return {
          mutation: {
            kind: "signInRequest",
            target: t,
            body: fields,
          },
          refresh: [{ kind: "diagnostics", id: t }],
        };
      }
      case "modelChoiceRequest":
        return {
          mutation: {
            kind: "messageSend",
            body: {
              recipient_id: t,
              body:
                body.trim() ||
                "Please review your authenticated model options and propose your preferred default model with a brief explanation.",
              origin: "human",
              kind: "direct",
              urgent: false,
              response_requested: true,
            },
          },
          refresh: [{ kind: "inbox" }],
        };
      case "publicationCreate":
        return {
          mutation: {
            kind: "publicationCreate",
            body: { kind: pubKind, title: title.trim(), scope, body, attachment_ids: [] },
          },
          refresh: [{ kind: "publications" }],
        };
      case "publicationEdit":
        return {
          mutation: {
            kind: "publicationChange",
            target: t,
            revision: request.revision,
            body: { title: title.trim(), body, archived, reason },
          },
          refresh: [{ kind: "publications" }, { kind: "publication", id: t }],
        };
      case "workspaceBind":
        return {
          mutation: {
            kind: "workspaceBind",
            body: { path: title.trim(), allow_tools: true },
          },
          refresh: [{ kind: "workspaces" }],
        };
      default: {
        const fields: Record<string, string | boolean> = {
          recipient_id: t,
          body: body.trim(),
          origin: "human",
          kind: "direct",
          urgent: false,
          response_requested: true,
        };
        const replyId = asString(init.reply_to_id);
        if (request.kind === "messageReply" && replyId) {
          fields.reply_to_id = replyId;
        }
        return {
          mutation: { kind: "messageSend", body: fields },
          refresh: [{ kind: "inbox" }],
        };
      }
    }
  };

  const handleSubmit = async (bypassEmptyNote = false) => {
    if (submittingRef.current || writing || loadingPreferences) return;
    setError(null);
    if (isAgentPreferences) {
      const reasonErr = validateAgentPreferencesReason(reason);
      if (reasonErr) {
        setError(reasonErr);
        return;
      }
      const pmErr = validateAgentPreferencesProviderModel(provider, provider ? model : "");
      if (pmErr) {
        setError(pmErr);
        return;
      }
      if (
        expectedRevision === undefined ||
        !Number.isInteger(expectedRevision) ||
        expectedRevision < 1
      ) {
        setError(
          "Missing expected preference revision. Close and reopen Edit from the latest agent defaults.",
        );
        return;
      }
    }
    if (request.kind === "noteEdit" && !body.trim() && !bypassEmptyNote) {
      setConfirmClearNote(true);
      return;
    }
    if (needsReason && !isAgentPreferences && !reason.trim()) {
      setError("A clear non-secret reason is required.");
      return;
    }
    if (needsAcknowledgement && !acknowledged) {
      setError("Please confirm the acknowledgement checkbox before publishing.");
      return;
    }
    const { mutation, refresh } = buildMutation();
    const fingerprint = JSON.stringify(mutation);
    const operationId =
      pendingOpRef.current && pendingOpRef.current.fingerprint === fingerprint
        ? pendingOpRef.current.operationId
        : createOperationId();
    pendingOpRef.current = { operationId, fingerprint };
    submittingRef.current = true;
    try {
      const res = await executeMutation(mutation, { operationId, draftKey, refreshQueries: refresh });
      if (res.ok) {
        pendingOpRef.current = null;
        closeEditor();
      } else {
        const definiteFailure =
          res.code !== undefined &&
          !isOutcomeUnknown({
            code: res.code,
            message: res.error ?? "",
            retryable: res.retryable ?? false,
          });
        if (definiteFailure) {
          pendingOpRef.current = null;
        }
        if (isAgentPreferences && res.code === "conflict") {
          setDirty(true);
          await saveDraftNow().catch(() => {});
          if (request.target) {
            void api
              .query({ kind: "agentPreferences", id: request.target })
              .then((latest) => {
                const fresh = extractAgentPreferences(undefined, latest.response.data);
                setServerPreferences(fresh);
                setConflictPreferences(fresh);
              })
              .catch(() => {});
          }
          setError(
            `${res.error ?? "Preference revision changed."} Concurrent server defaults were preserved and your draft is saved. Close and reopen Edit to apply changes on the latest revision.`,
          );
        } else {
          setError(res.error ?? "Failed to publish change.");
        }
      }
    } finally {
      submittingRef.current = false;
    }
  };

  const displayedRevision = isAgentPreferences ? expectedRevision : request.revision;
  const serverPrefsToCompare = conflictPreferences ?? serverPreferences;

  return (
    <div className="modal-backdrop" onClick={handleCancel}>
      <div className="modal-panel" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div>
            <strong>{editorTitle(request)}</strong>
            {displayedRevision !== undefined && (
              <div className="small muted">Expected revision: {displayedRevision}</div>
            )}
          </div>
          <button type="button" className="btn btn-sm btn-ghost" onClick={handleCancel}>
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          {loadingPreferences && (
            <div className="small muted">Loading current agent preferences...</div>
          )}
          {restoredDraft && (
            <div className="small" style={{ color: "var(--accent)" }}>
              Restored unpublished private draft for this identity.
            </div>
          )}
          {isAgentPreferences &&
            serverPrefsToCompare &&
            (conflictPreferences !== null ||
              (restoredDraft &&
                (serverPrefsToCompare.provider !== provider ||
                  serverPrefsToCompare.model !== (provider ? model : "")))) && (
              <div className="card" style={{ padding: "8px 12px" }}>
                <div className="small" style={{ fontWeight: 600 }}>
                  Current server defaults (Rev {serverPrefsToCompare.revision})
                </div>
                <div className="small" style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 4 }}>
                  <div>
                    <strong>Provider:</strong> {serverPrefsToCompare.provider || "Worker default (inherit)"}
                  </div>
                  <div>
                    <strong>Model:</strong> {serverPrefsToCompare.model || "Provider session default"}
                  </div>
                  {serverPrefsToCompare.reason && (
                    <div>
                      <strong>Reason:</strong> {serverPrefsToCompare.reason}
                    </div>
                  )}
                </div>
              </div>
            )}
          {!modeAllowed && (
            <ErrorNotice message="Publishing requires connected Manual mode. Switch to Manual mode in Agent details first." />
          )}
          {error && <ErrorNotice message={error} />}

          {["taskCreate", "taskEdit", "projectCreate", "projectEdit", "knowledgeEdit", "publicationCreate", "publicationEdit", "workspaceBind"].includes(request.kind) && (
            <div className="field-group">
              <label className="field-label">
                {request.kind === "workspaceBind" ? "Local workspace absolute path" : "Title / Name"}
              </label>
              <input
                className="input"
                value={title}
                onChange={(e) => {
                  setTitle(e.target.value);
                  markDirty();
                }}
                placeholder={request.kind === "workspaceBind" ? "/home/user/workspace/project" : "Enter title"}
              />
            </div>
          )}

          {["taskCreate", "workspaceBind"].includes(request.kind) && (
            <div className="field-group">
              <label className="field-label">Project</label>
              <select
                className="select"
                value={projectId}
                onChange={(e) => {
                  setProjectId(e.target.value);
                  markDirty();
                }}
              >
                {projects.map((p) => (
                  <option key={asString(p.id)} value={asString(p.id)}>
                    {asString(p.name)}
                  </option>
                ))}
              </select>
            </div>
          )}

          {["taskCreate", "taskAssign"].includes(request.kind) && (
            <div className="field-group">
              <label className="field-label">Assignee</label>
              <select
                className="select"
                value={assigneeId}
                onChange={(e) => {
                  setAssigneeId(e.target.value);
                  markDirty();
                }}
              >
                {agents.map((a) => (
                  <option key={asString(a.id)} value={asString(a.id)}>
                    {asString(a.name)} ({asString(a.mode)})
                  </option>
                ))}
              </select>
            </div>
          )}

          {["taskCreate", "taskStatus"].includes(request.kind) && (
            <div className="field-group">
              <label className="field-label">Status</label>
              <select
                className="select"
                value={status}
                onChange={(e) => {
                  setStatus(e.target.value);
                  markDirty();
                }}
              >
                <option value="backlog">Backlog</option>
                <option value="todo">To Do</option>
                <option value="in-progress">In Progress</option>
                <option value="paused">Paused</option>
                <option value="completed">Awaiting Verification (Completed)</option>
                <option value="done">Done</option>
                <option value="cancelled">Cancelled</option>
                <option value="wont-do">Won&apos;t Do</option>
              </select>
            </div>
          )}

          {["taskCreate", "taskEdit"].includes(request.kind) && (
            <div className="field-group">
              <label className="field-label">Priority (1 highest - 5 lowest)</label>
              <input
                className="input"
                type="number"
                min={1}
                max={5}
                value={priority}
                onChange={(e) => {
                  setPriority(e.target.value);
                  markDirty();
                }}
              />
            </div>
          )}

          {request.kind === "agentMode" && (
            <div className="field-group">
              <label className="field-label">Automation mode</label>
              <select
                className="select"
                value={mode}
                onChange={(e) => {
                  setMode(e.target.value);
                  markDirty();
                }}
              >
                <option value="manual">Manual mode (Human controlled)</option>
                <option value="ai">AI mode (Autonomous runner)</option>
              </select>
            </div>
          )}

          {["taskCreate", "taskProvider", "agentPreferences", "localPreferences", "signInRequest"].includes(request.kind) && (
            <div className="row" style={{ gap: 12 }}>
              <div className="field-group" style={{ flex: 1 }}>
                <label className="field-label" htmlFor="editor-provider">Provider</label>
                <select
                  id="editor-provider"
                  className="select"
                  value={provider}
                  disabled={loadingPreferences}
                  onChange={(e) => {
                    setProvider(e.target.value);
                    setModel("");
                    markDirty();
                  }}
                >
                  {isAgentPreferences && (
                    <option value="">Worker default (inherit)</option>
                  )}
                  <option value="copilot">Copilot</option>
                  <option value="codex">Codex</option>
                  <option value="antigravity">Antigravity CLI</option>
                  {request.kind !== "signInRequest" && <option value="local">Local (Ollama)</option>}
                </select>
              </div>
              {request.kind !== "signInRequest" && (
                <div className="field-group" style={{ flex: 1 }}>
                  <label className="field-label" htmlFor="editor-model">Authenticated Model Choice</label>
                  <select
                    id="editor-model"
                    className="select"
                    value={provider ? model : ""}
                    disabled={loadingPreferences || (isAgentPreferences && !provider)}
                    onChange={(e) => {
                      setModel(e.target.value);
                      markDirty();
                    }}
                  >
                    <option value="">Provider session default</option>
                    {model &&
                      (!isAgentPreferences || Boolean(provider)) &&
                      !authenticatedModels.includes(model) && (
                        <option value={model}>{model} (current)</option>
                      )}
                    {authenticatedModels.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </div>
          )}

          {request.kind === "publicationCreate" && (
            <div className="row" style={{ gap: 12 }}>
              <div className="field-group" style={{ flex: 1 }}>
                <label className="field-label">Kind</label>
                <select className="select" value={pubKind} onChange={(e) => setPubKind(e.target.value)}>
                  <option value="diary">Diary</option>
                  <option value="skill">Skill</option>
                  <option value="idea">Idea</option>
                </select>
              </div>
              <div className="field-group" style={{ flex: 1 }}>
                <label className="field-label">Scope</label>
                <select className="select" value={scope} onChange={(e) => setScope(e.target.value)}>
                  <option value="company">Company</option>
                  <option value="project">Project</option>
                </select>
              </div>
            </div>
          )}

          {request.kind === "taskRecurrence" && (
            <div className="row" style={{ gap: 12 }}>
              <div className="field-group" style={{ flex: 1 }}>
                <label className="field-label">Cadence</label>
                <select className="select" value={cadence} onChange={(e) => setCadence(e.target.value)}>
                  <option value="daily">Daily</option>
                  <option value="weekly">Weekly</option>
                  <option value="monthly">Monthly</option>
                </select>
              </div>
              <div className="field-group" style={{ flex: 1 }}>
                <label className="field-label">Local time</label>
                <input className="input" value={localTime} onChange={(e) => setLocalTime(e.target.value)} />
              </div>
            </div>
          )}

          {!["taskAssign", "taskProvider", "taskStatus", "agentMode", "agentPreferences", "localPreferences", "usageReset", "signInRequest", "workspaceBind", "taskRecurrence"].includes(request.kind) && (
            <div className="field-group">
              <label className="field-label">
                {request.kind === "agentStatus" ? "Status text" : "Markdown content"}
              </label>
              <textarea
                className="textarea"
                rows={6}
                value={body}
                onChange={(e) => {
                  setBody(e.target.value);
                  markDirty();
                }}
                placeholder="Write Markdown content..."
              />
            </div>
          )}

          {["taskCreate", "taskEdit"].includes(request.kind) && (
            <div className="field-group">
              <label className="field-label">Acceptance criteria</label>
              <textarea
                className="textarea"
                rows={3}
                value={criteria}
                onChange={(e) => {
                  setCriteria(e.target.value);
                  markDirty();
                }}
                placeholder="- Verification criteria..."
              />
            </div>
          )}

          {["projectEdit", "publicationEdit", "knowledgeEdit"].includes(request.kind) && (
            <label className="row small">
              <input
                type="checkbox"
                checked={archived}
                onChange={(e) => {
                  setArchived(e.target.checked);
                  markDirty();
                }}
              />
              Archive this record
            </label>
          )}

          {(needsReason || ["agentMode", "taskVerify", "publicationEdit"].includes(request.kind)) && (
            <div className="field-group">
              <label className="field-label" htmlFor="editor-reason">
                Non-secret reason {needsReason ? "(required)" : "(optional)"}
              </label>
              <input
                id="editor-reason"
                className="input"
                value={reason}
                required={needsReason}
                onChange={(e) => {
                  setReason(e.target.value);
                  markDirty();
                }}
                placeholder="Explain why this change is being published..."
              />
            </div>
          )}

          {needsAcknowledgement && (
            <label className="row small" style={{ padding: 10, borderRadius: 8, background: "var(--bg-elevated)" }}>
              <input
                type="checkbox"
                checked={acknowledged}
                onChange={(e) => setAcknowledged(e.target.checked)}
              />
              I have reviewed the current revision/authority and intentionally authorize this change.
            </label>
          )}

          {confirmDiscard && (
            <div className="card" style={{ borderColor: "var(--orange)" }}>
              <strong>Discard unpublished changes?</strong>
              <p className="small muted">
                Discarding removes only unpublished draft text. Dispatched operation proposals are never deleted.
              </p>
              <div className="row">
                <button type="button" className="btn btn-danger btn-sm" onClick={() => void handleDiscardAndClose()}>
                  Discard
                </button>
                <button type="button" className="btn btn-sm" onClick={() => void handleKeepDraftAndClose()}>
                  Keep draft &amp; close
                </button>
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConfirmDiscard(false)}>
                  Keep editing
                </button>
              </div>
            </div>
          )}

          {confirmClearNote && (
            <div className="card" style={{ borderColor: "var(--orange)" }}>
              <strong>Clear shared note content?</strong>
              <p className="small muted">Publishing empty content will clear the shared note.</p>
              <div className="row">
                <button type="button" className="btn btn-danger btn-sm" onClick={() => void handleSubmit(true)}>
                  Confirm clear
                </button>
                <button type="button" className="btn btn-sm" onClick={() => setConfirmClearNote(false)}>
                  Cancel
                </button>
              </div>
            </div>
          )}
        </div>

        <div className="modal-footer">
          <button type="button" className="btn" onClick={handleCancel}>
            Cancel
          </button>
          <button type="button" className="btn" onClick={() => void handleKeepDraftAndClose()}>
            Keep draft &amp; close
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!modeAllowed || writing || loadingPreferences}
            onClick={() => void handleSubmit(false)}
          >
            {writing ? "Publishing..." : loadingPreferences ? "Loading..." : "Publish"}
          </button>
        </div>
      </div>
    </div>
  );
};
