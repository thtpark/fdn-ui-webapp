import React, { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import type { EditorRequest, JSONObject, Mutation, ReadQuery } from "@shared/types";
import { asArray, asBool, asNumber, asObject, asString, isOutcomeUnknown } from "@shared/types";
import {
  allowedTaskStatusTransitions,
  applyTaskEditDraft,
  buildTaskArchivePayload,
  buildTaskEditDraft,
  buildTaskEditPayload,
  buildTaskProviderPayload,
  buildTaskStatusPayload,
  buildTaskStopPayload,
  extractAuthenticatedModels,
  formatTaskStatusLabel,
  getInitialTaskEditValues,
  isTerminalTaskStatus,
  normalizeTaskStatus,
  parseTaskImportance,
  validateChangeReason,
  type TaskEditDraftField,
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
  const isTypedTaskChange = [
    "taskEdit",
    "taskStatus",
    "taskProvider",
    "taskStop",
    "taskArchive",
  ].includes(request.kind);
  const activeRunObj = asObject(init.active_run);
  const hasActiveRun = activeRunObj !== undefined;
  const waitingObj = asObject(init.waiting);
  const currentTaskStatus = normalizeTaskStatus(asString(init.status));
  const statusTransitions =
    request.kind === "taskStatus"
      ? allowedTaskStatusTransitions(currentTaskStatus, hasActiveRun)
      : [];

  const taskEditBaseline = request.kind === "taskEdit" ? getInitialTaskEditValues(init) : null;

  const [title, setTitle] = useState(
    taskEditBaseline ? taskEditBaseline.title : asString(init.title) ?? asString(init.name) ?? "",
  );
  const [body, setBody] = useState(
    taskEditBaseline
      ? taskEditBaseline.body
      : asString(init.description) ?? asString(init.body) ?? asString(init.content) ?? asString(init.text) ?? "",
  );
  const [criteria, setCriteria] = useState(
    taskEditBaseline ? taskEditBaseline.criteria : asString(init.acceptance_criteria) ?? "",
  );
  const [projectId, setProjectId] = useState(
    asString(init.project_id) ?? asString(projects[0]?.id) ?? "",
  );
  const [assigneeId, setAssigneeId] = useState(
    asString(init.assignee_id) ?? snapshot.actor?.id ?? "",
  );
  const [status, setStatus] = useState(
    request.kind === "taskStatus"
      ? statusTransitions[0] ?? (currentTaskStatus || "todo")
      : asString(init.status) ?? "todo",
  );
  const [priority, setPriority] = useState(
    taskEditBaseline ? taskEditBaseline.priority : String(asNumber(init.priority) ?? 3),
  );
  const [importance, setImportance] = useState(
    taskEditBaseline ? taskEditBaseline.importance : String(parseTaskImportance(init.importance) ?? 2),
  );
  const [provider, setProvider] = useState(
    request.kind === "taskProvider"
      ? asString(init.provider) ?? ""
      : asString(init.provider) ?? asString(init.preferred_provider) ?? "copilot",
  );
  const [model, setModel] = useState(
    asString(init.model) ?? asString(init.preferred_model) ?? "",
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
  const [conflictServerRev, setConflictServerRev] = useState<number | null>(null);
  const [restoredDraft, setRestoredDraft] = useState(false);
  const [restoredDraftNotice, setRestoredDraftNotice] = useState<string | null>(null);
  const submittingRef = useRef(false);
  const userEditedRef = useRef(false);
  const pendingOpRef = useRef<{ operationId: string; fingerprint: string } | null>(null);

  // Restore saved private draft
  useEffect(() => {
    let active = true;
    void api.getDraft(draftKey).then((res) => {
      if (!active || !res.draft || userEditedRef.current) return;
      const d = asObject(res.draft);
      if (!d) return;
      if (request.kind === "taskEdit") {
        const restored = applyTaskEditDraft(init, d, request.revision);
        if (!restored.hasChanges) return;
        setTitle(restored.values.title);
        setBody(restored.values.body);
        setCriteria(restored.values.criteria);
        setPriority(restored.values.priority);
        setImportance(restored.values.importance);
        setReason(restored.values.reason);
        setRestoredDraft(true);
        if (
          restored.baseRevision !== undefined &&
          request.revision !== undefined &&
          restored.baseRevision !== request.revision
        ) {
          const fieldLabels: Record<TaskEditDraftField, string> = {
            title: "title",
            body: "description",
            criteria: "acceptance criteria",
            priority: "priority",
            importance: "importance",
          };
          const restoredSummary =
            restored.restoredFields.length > 0
              ? `your edited fields (${restored.restoredFields.map((f) => fieldLabels[f]).join(", ")})`
              : "your saved reason";
          setRestoredDraftNotice(
            `Restored ${restoredSummary} from revision ${restored.baseRevision} onto revision ${request.revision}. Untouched fields reflect the latest task state.`,
          );
        } else {
          setRestoredDraftNotice(null);
        }
        setDirty(true);
        return;
      } else if (request.kind === "taskStatus") {
        const draftStatus = asString(d.status);
        const draftReason = asString(d.reason);
        let applied = false;
        let statusWarning: string | null = null;
        if (draftStatus) {
          if ((statusTransitions as readonly string[]).includes(draftStatus)) {
            setStatus(draftStatus);
            applied = true;
          } else {
            statusWarning = `Saved status (${formatTaskStatusLabel(draftStatus)}) is no longer an allowed transition from ${formatTaskStatusLabel(currentTaskStatus || "the current status")}. Review the next status before publishing.`;
          }
        }
        if (draftReason !== undefined && draftReason.length > 0) {
          setReason(draftReason);
          applied = true;
        }
        if (!applied && !statusWarning) return;
        setRestoredDraft(true);
        setRestoredDraftNotice(statusWarning);
        setDirty(true);
        return;
      } else if (request.kind === "taskProvider") {
        const rawEdited = asArray(d.edited_fields);
        const baseRev = asNumber(d.base_revision);
        const restoreProviderFields =
          rawEdited !== undefined
            ? rawEdited.some((f) => f === "provider" || f === "model")
            : !(baseRev !== undefined && request.revision !== undefined && baseRev !== request.revision);
        let applied = false;
        if (restoreProviderFields) {
          if (asString(d.provider) !== undefined) {
            setProvider(asString(d.provider) ?? "");
            applied = true;
          }
          if (asString(d.model) !== undefined) {
            setModel(asString(d.model) ?? "");
            applied = true;
          }
        }
        const draftReason = asString(d.reason);
        if (draftReason !== undefined && draftReason.length > 0) {
          setReason(draftReason);
          applied = true;
        }
        if (!applied) return;
        setRestoredDraft(true);
        setRestoredDraftNotice(null);
        setDirty(true);
        return;
      } else if (request.kind === "taskStop" || request.kind === "taskArchive") {
        const draftReason = asString(d.reason);
        if (draftReason === undefined || draftReason.length === 0) return;
        setReason(draftReason);
        setRestoredDraft(true);
        setRestoredDraftNotice(null);
        setDirty(true);
        return;
      } else {
        if (asString(d.title) !== undefined) setTitle(asString(d.title) ?? "");
        if (asString(d.body) !== undefined) setBody(asString(d.body) ?? "");
        if (asString(d.criteria) !== undefined) setCriteria(asString(d.criteria) ?? "");
        if (asString(d.reason) !== undefined) setReason(asString(d.reason) ?? "");
      }
      setRestoredDraft(true);
      setRestoredDraftNotice(null);
      setDirty(true);
    }).catch(() => {});
    return () => {
      active = false;
    };
  }, [draftKey, request.id, request.kind, request.revision]);

  // Load authenticated model options when editing provider/model
  const modelTargetId =
    request.kind === "agentPreferences"
      ? request.target ?? snapshot.actor?.id ?? ""
      : request.kind === "taskProvider"
        ? asString(init.assignee_id) || snapshot.actor?.id || ""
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

  const authenticatedModels = extractAuthenticatedModels(modelOptionsState.value, provider);
  const modelChoices =
    request.kind === "taskProvider" && model && provider && !authenticatedModels.includes(model)
      ? [model, ...authenticatedModels]
      : authenticatedModels;

  const markDirty = () => {
    userEditedRef.current = true;
    setDirty(true);
  };

  const saveDraftNow = async () => {
    let payload: JSONObject | null;
    if (request.kind === "taskEdit") {
      payload = buildTaskEditDraft(
        init,
        { title, body, criteria, priority, importance, reason },
        request.revision,
      );
    } else if (request.kind === "taskStatus") {
      payload =
        dirty || reason !== ""
          ? {
              version: 2,
              ...(request.revision !== undefined ? { base_revision: request.revision } : {}),
              status,
              ...(reason !== "" ? { reason } : {}),
            }
          : null;
    } else if (request.kind === "taskProvider") {
      const initialProvider = asString(init.provider) ?? "";
      const initialModel = asString(init.model) ?? "";
      const providerChanged = provider !== initialProvider || model !== initialModel;
      if (!providerChanged && reason === "") {
        payload = null;
      } else {
        payload = {
          version: 2,
          ...(request.revision !== undefined ? { base_revision: request.revision } : {}),
          edited_fields: providerChanged ? ["provider", "model"] : [],
          ...(providerChanged ? { provider, model } : {}),
          ...(reason !== "" ? { reason } : {}),
        };
      }
    } else if (request.kind === "taskStop" || request.kind === "taskArchive") {
      payload = reason !== "" ? { reason } : null;
    } else {
      payload = { title, body, criteria, reason };
    }
    if (payload === null) {
      await api.deleteDraft(draftKey);
      return;
    }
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
    "usageReset",
    "signInRequest",
    "taskEdit",
    "taskStatus",
    "taskProvider",
    "taskStop",
    "taskArchive",
  ].includes(request.kind);

  const connectedManual =
    snapshot.connected && snapshot.actor?.active === true && snapshot.actor?.mode === "manual";

  const modeAllowed =
    request.kind === "agentMode" || request.kind === "knowledgeEdit" ? true : connectedManual;

  const statusTransitionBlocked =
    request.kind === "taskStatus" && statusTransitions.length === 0;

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
      case "taskEdit": {
        const parsedPriority = Number(priority);
        const parsedImportance = Number(importance);
        return {
          mutation: {
            kind: "taskChange",
            target: t,
            revision: request.revision,
            body: buildTaskEditPayload(
              init,
              {
                title,
                description: body,
                acceptance_criteria: criteria,
                priority: parsedPriority,
                importance: parsedImportance,
              },
              reason,
            ),
          },
          refresh: [
            { kind: "task", id: t },
            { kind: "taskHistory", id: t },
            { kind: "tasks", limit: 200 },
            { kind: "taskSummary" },
          ],
        };
      }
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
            body: buildTaskProviderPayload(provider, model, reason),
          },
          refresh: [
            { kind: "task", id: t },
            { kind: "taskHistory", id: t },
            { kind: "tasks", limit: 200 },
            { kind: "taskSummary" },
          ],
        };
      case "taskStatus":
        return {
          mutation: {
            kind: "taskChange",
            target: t,
            revision: request.revision,
            body: buildTaskStatusPayload(status, reason, {
              currentStatus: currentTaskStatus || undefined,
              hasActiveRun,
            }),
          },
          refresh: [
            { kind: "task", id: t },
            { kind: "taskHistory", id: t },
            { kind: "tasks", limit: 200 },
            { kind: "taskSummary" },
          ],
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
            body: buildTaskStopPayload(reason),
          },
          refresh: [
            { kind: "task", id: t },
            { kind: "runs", id: t },
            { kind: "taskHistory", id: t },
            { kind: "tasks", limit: 200 },
            { kind: "taskSummary" },
          ],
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
            body: buildTaskArchivePayload(reason),
          },
          refresh: [
            { kind: "task", id: t },
            { kind: "taskHistory", id: t },
            { kind: "tasks", limit: 200 },
            { kind: "taskSummary" },
          ],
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
            revision: request.revision,
            body: { provider, model, ...(reason.trim() ? { reason: reason.trim() } : {}) },
          },
          refresh: [{ kind: "agents" }, { kind: "agent", id: t }],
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
    if (submittingRef.current) return;
    setError(null);
    setConflictServerRev(null);
    if (request.kind === "noteEdit" && !body.trim() && !bypassEmptyNote) {
      setConfirmClearNote(true);
      return;
    }
    if (needsReason) {
      const reasonErr = validateChangeReason(reason);
      if (reasonErr) {
        setError(reasonErr);
        return;
      }
    }
    if (needsAcknowledgement && !acknowledged) {
      setError("Please confirm the acknowledgement checkbox before publishing.");
      return;
    }

    let built: { mutation: Mutation; refresh: ReadQuery[] };
    try {
      built = buildMutation();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return;
    }

    const { mutation, refresh } = built;
    const fingerprint = JSON.stringify({
      kind: mutation.kind,
      target: mutation.target ?? "",
      revision: mutation.revision ?? null,
      body: mutation.body ?? {},
    });
    const operationId =
      pendingOpRef.current && pendingOpRef.current.fingerprint === fingerprint
        ? pendingOpRef.current.operationId
        : createOperationId();

    submittingRef.current = true;
    try {
      const res = await executeMutation(mutation, {
        operationId,
        draftKey,
        refreshQueries: refresh,
      });
      if (res.ok) {
        pendingOpRef.current = null;
        closeEditor();
      } else {
        const uncertain = res.code
          ? isOutcomeUnknown({ code: res.code, message: res.error ?? "", retryable: false })
          : false;
        pendingOpRef.current = uncertain ? { operationId, fingerprint } : null;
        setError(res.error ?? "Failed to publish change.");
        if (res.code === "conflict" && isTypedTaskChange && request.target) {
          void loadResource({ kind: "task", id: request.target }).then((fresh) => {
            const latestRev = asNumber(asObject(fresh.value)?.revision);
            if (latestRev !== undefined) {
              setConflictServerRev(latestRev);
            }
          });
        }
      }
    } finally {
      submittingRef.current = false;
    }
  };

  return (
    <div className="modal-backdrop" onClick={handleCancel}>
      <div className="modal-panel" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div>
            <strong>{editorTitle(request)}</strong>
            {request.revision !== undefined && (
              <div className="small muted">Expected revision: {request.revision}</div>
            )}
          </div>
          <button type="button" className="btn btn-sm btn-ghost" onClick={handleCancel}>
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          {restoredDraft && (
            <div className="small" style={{ color: "var(--accent)" }}>
              {restoredDraftNotice ?? "Restored unpublished private draft for this identity."}
            </div>
          )}
          {!modeAllowed && (
            <ErrorNotice message="Publishing requires connected Manual mode. Switch to Manual mode in Agent details first." />
          )}
          {error && <ErrorNotice message={error} />}
          {conflictServerRev !== null &&
            request.revision !== undefined &&
            conflictServerRev !== request.revision && (
              <div className="card small" style={{ borderColor: "var(--orange)" }}>
                Latest task state is now revision <strong>{conflictServerRev}</strong> (this dialog targets
                revision <strong>{request.revision}</strong>). Your edits are preserved below — keep draft
                and close to review the latest task before publishing again.
              </div>
            )}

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

          {request.kind === "taskCreate" && (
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

          {request.kind === "taskStatus" && (
            <div className="field-group">
              <div className="small muted" style={{ marginBottom: 6 }}>
                Current status: <strong>{formatTaskStatusLabel(currentTaskStatus || "unknown")}</strong>
                {hasActiveRun && " (active run)"}
              </div>
              {statusTransitions.length > 0 ? (
                <>
                  <label className="field-label">Next status</label>
                  <select
                    className="select"
                    aria-label="Status"
                    value={status}
                    onChange={(e) => {
                      setStatus(e.target.value);
                      markDirty();
                    }}
                  >
                    {statusTransitions.map((st) => (
                      <option key={st} value={st}>
                        {formatTaskStatusLabel(st)}
                      </option>
                    ))}
                  </select>
                  {waitingObj && status === "todo" && (
                    <div className="small muted" style={{ marginTop: 4 }}>
                      This task has a recorded blocker ({asString(waitingObj.kind) ?? "waiting"}); moving to
                      To Do requires resolving the blocker through clarity review.
                    </div>
                  )}
                </>
              ) : (
                <div className="small muted">
                  Direct status changes are not available from{" "}
                  <strong>{formatTaskStatusLabel(currentTaskStatus || "this status")}</strong>. Use the
                  dedicated verification or archive action instead.
                </div>
              )}
            </div>
          )}

          {request.kind === "taskCreate" && (
            <div className="field-group">
              <label className="field-label">Priority (1 highest - 4 lowest)</label>
              <input
                className="input"
                type="number"
                min={1}
                max={4}
                value={priority}
                onChange={(e) => {
                  setPriority(e.target.value);
                  markDirty();
                }}
              />
            </div>
          )}

          {request.kind === "taskEdit" && (
            <div className="row" style={{ gap: 12 }}>
              <div className="field-group" style={{ flex: 1 }}>
                <label className="field-label">Priority (1 highest - 4 lowest)</label>
                <input
                  className="input"
                  aria-label="Priority"
                  type="number"
                  min={1}
                  max={4}
                  value={priority}
                  onChange={(e) => {
                    setPriority(e.target.value);
                    markDirty();
                  }}
                />
              </div>
              <div className="field-group" style={{ flex: 1 }}>
                <label className="field-label">Importance (1 highest - 3 lowest)</label>
                <select
                  className="select"
                  aria-label="Importance"
                  value={importance}
                  onChange={(e) => {
                    setImportance(e.target.value);
                    markDirty();
                  }}
                >
                  <option value="1">1 · High</option>
                  <option value="2">2 · Normal</option>
                  <option value="3">3 · Low</option>
                </select>
              </div>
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
                <label className="field-label">Provider</label>
                <select
                  className="select"
                  aria-label="Provider"
                  value={provider}
                  onChange={(e) => {
                    setProvider(e.target.value);
                    setModel("");
                    markDirty();
                  }}
                >
                  {request.kind === "taskProvider" && (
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
                  <label className="field-label">Authenticated Model Choice</label>
                  <select
                    className="select"
                    aria-label="Authenticated Model Choice"
                    value={provider ? model : ""}
                    disabled={request.kind === "taskProvider" && !provider}
                    onChange={(e) => {
                      setModel(e.target.value);
                      markDirty();
                    }}
                  >
                    <option value="">
                      {request.kind === "taskProvider" && !provider
                        ? "Worker default"
                        : "Provider session default"}
                    </option>
                    {modelChoices.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </div>
          )}

          {request.kind === "taskStop" && (
            <div className="card small" style={{ background: "var(--bg-elevated)" }}>
              {activeRunObj ? (
                <div>
                  Requesting stop for active run{" "}
                  <code className="inline-code">{asString(activeRunObj.id) ?? "active"}</code>
                  {asString(activeRunObj.kind) ? ` (${asString(activeRunObj.kind)})` : ""}.
                  {asBool(activeRunObj.stop_requested) && " A stop request is already recorded."}
                </div>
              ) : (
                <div className="muted">
                  No active run is currently reported on this task. Stopping requires an active run.
                </div>
              )}
            </div>
          )}

          {request.kind === "taskArchive" && (
            <div className="card small" style={{ background: "var(--bg-elevated)" }}>
              <div>
                Current status: <strong>{formatTaskStatusLabel(currentTaskStatus || "unknown")}</strong>
                {hasActiveRun && " (active run)"}
              </div>
              {(!isTerminalTaskStatus(currentTaskStatus) || hasActiveRun) && (
                <div className="muted" style={{ marginTop: 4 }}>
                  Only stopped terminal tasks (Done, Won&apos;t Do, or Cancelled) can be archived.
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

          {!["taskAssign", "taskProvider", "taskStatus", "taskStop", "taskArchive", "agentMode", "agentPreferences", "localPreferences", "usageReset", "signInRequest", "workspaceBind", "taskRecurrence"].includes(request.kind) && (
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
              <label className="field-label">
                Non-secret reason {needsReason ? "(required)" : "(optional)"}
              </label>
              <input
                className="input"
                aria-label="Non-secret reason"
                value={reason}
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
            disabled={!modeAllowed || writing || statusTransitionBlocked}
            onClick={() => void handleSubmit(false)}
          >
            {writing ? "Publishing..." : "Publish"}
          </button>
        </div>
      </div>
    </div>
  );
};
