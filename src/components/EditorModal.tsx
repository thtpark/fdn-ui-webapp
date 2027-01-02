import React, { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import {
  formatDiscussionParentId,
  inspectCommentReplyTarget,
  INVALID_REPLY_PARENT_ERROR,
} from "@shared/discussion";
import type { EditorRequest, JSONObject, Mutation, ReadQuery } from "@shared/types";
import { asArray, asBool, asNumber, asObject, asString, isOutcomeUnknown } from "@shared/types";
import {
  buildTaskVerifyPayload,
  type TaskVerifyDecision,
  validateNoteChangeReason,
} from "@shared/commands";
import { getManualWriteEligibility } from "@shared/writePolicy";
import { DEFAULT_TASK_PRIORITY_RANK, priorityForRank, TASK_PRIORITIES } from "@shared/taskDetail";
import { api } from "../api/client";
import { useApp } from "../state/AppContext";
import { ErrorNotice } from "./Common";
import { canSupportTask, taskCoordinationAccess } from "@shared/taskCoordination";
import { coordinationEditors, useCoordinationFields } from "./CoordinationFields";

function createOperationId(): string {
  if (typeof globalThis.crypto !== "undefined" && typeof globalThis.crypto.randomUUID === "function") {
    return `ui_${globalThis.crypto.randomUUID()}`;
  }
  return `ui_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

function formatDraftSaveError(err: unknown): string {
  if (err instanceof Error && err.message.trim()) {
    return err.message.trim();
  }
  return "local draft storage is unavailable";
}

function editorTitle(req: EditorRequest): string {
  const titles: Record<EditorRequest["kind"], string> = {
    taskCreate: "New task",
    taskEdit: "Edit task details",
    taskCompletion: "Change completion mode",
    taskSupport: "Request support",
    taskDismiss: "Dismiss support request",
    taskInherit: "Use parent priority",
    projectRoutes: "Edit support routes",
    taskAssign: "Assign task",
    taskProvider: "Task provider & model preference",
    taskWorkspace: "Override local workspace",
    taskStatus: "Change task status",
    taskApprove: "Approve task specification",
    taskVerify: "Review & Verify",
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
  const mountedRef = useRef(true);
  const submittingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const init = request.initial ?? {};
  const replyTarget =
    request.kind === "commentAdd"
      ? inspectCommentReplyTarget(init)
      : { hasParent: false, valid: true as const };
  const draftKey =
    request.draftKey ??
    (request.kind === "commentAdd" && replyTarget.hasParent && replyTarget.valid && replyTarget.parentId
      ? `commentReply:${request.target ?? "new"}:${replyTarget.parentId}`
      : `${request.kind}:${request.target ?? "new"}`);

  const [title, setTitle] = useState(asString(init.title) ?? asString(init.name) ?? "");
  const [body, setBody] = useState(
    asString(init.description) ?? asString(init.body) ?? asString(init.content) ?? asString(init.text) ?? "",
  );
  const [criteria, setCriteria] = useState(asString(init.acceptance_criteria) ?? "");
  const [projectId, setProjectId] = useState(
    asString(init.project_id) ?? asString(projects[0]?.id) ?? "",
  );
  useEffect(() => {
    if (request.kind === "taskCreate" && !projectId && projects.length) setProjectId(asString(projects[0].id) ?? "");
  }, [request.kind, projectId, projects]);
  const [assigneeId, setAssigneeId] = useState(
    asString(init.assignee_id) ?? (init.support_for ? "" : snapshot.actor?.id ?? ""),
  );
  const selectedProject = projects.find((p) => p.id === projectId);
  const assignees = init.support_for ? agents.filter((agent) => canSupportTask(agent, init, selectedProject)) : agents;
  const missingSupporter = !!init.support_for && !assignees.some((a) => a.id === assigneeId);
  const [status, setStatus] = useState(
    init.status === "backlog" ? "backlogged" : asString(init.status) ?? "todo",
  );
  const initialRank = priorityForRank(init.priority)?.rank;
  const [priorityRank, setPriorityRank] = useState(
    initialRank ?? (request.kind === "taskCreate" ? DEFAULT_TASK_PRIORITY_RANK : undefined),
  );
  const [provider, setProvider] = useState(
    asString(init.provider) ?? asString(init.preferred_provider) ?? (request.kind === "taskCreate" ? "" : "copilot"),
  );
  const [model, setModel] = useState(
    asString(init.model) ?? asString(init.preferred_model) ?? "",
  );
  const [mode, setMode] = useState(asString(init.mode) ?? "manual");
  const [pubKind, setPubKind] = useState(asString(init.kind) ?? "diary");
  const [scope, setScope] = useState(asString(init.scope) ?? "company");
  const [verifyDecision, setVerifyDecision] = useState<TaskVerifyDecision>(
    asString(init.decision) === "rework" ? "rework" : "accept",
  );
  const [reason, setReason] = useState("");
  const reviewedSpecGeneration = asNumber(init.spec_generation);
  const reviewedResultGeneration = asNumber(init.result_generation);
  const reviewedResultObj = asObject(init.result);
  const reviewedProjectId = asString(init.project_id);
  const [acknowledged, setAcknowledged] = useState(false);
  const [archived, setArchived] = useState(asBool(init.archived) ?? false);
  const [cadence, setCadence] = useState("weekly");
  const [localTime, setLocalTime] = useState("09:00");
  const [dirty, setDirty] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [confirmClearNote, setConfirmClearNote] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [restoredDraft, setRestoredDraft] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const [draftSaveFailed, setDraftSaveFailed] = useState(false);
  const [conflictBaseError, setConflictBaseError] = useState<string | null>(null);
  const [draftSavedNotice, setDraftSavedNotice] = useState<string | null>(null);
  const savingDraftRef = useRef(false);
  const userEditedRef = useRef(false);
  const pendingOpRef = useRef<{ operationId: string; fingerprint: string } | null>(null);

  // Restore saved private draft
  useEffect(() => {
    let active = true;
    void api.getDraft(draftKey).then((res) => {
      if (!active || !res.draft || userEditedRef.current) return;
      const d = asObject(res.draft);
      if (!d) return;
      if (asString(d.title) !== undefined) setTitle(asString(d.title) ?? "");
      if (asString(d.body) !== undefined) setBody(asString(d.body) ?? "");
      if (asString(d.criteria) !== undefined) setCriteria(asString(d.criteria) ?? "");
      if (asString(d.reason) !== undefined) setReason(asString(d.reason) ?? "");
      if (request.kind === "taskCreate" && typeof d.project_id === "string") setProjectId(d.project_id);
      coordination.restore(d);
      if (request.kind === "taskCreate" || request.kind === "taskEdit") {
        const saved = priorityForRank(d.priority);
        if (saved) setPriorityRank(saved.rank);
      }
      if (d.verifyDecision === "accept" || d.verifyDecision === "rework") {
        setVerifyDecision(d.verifyDecision);
      }
      setRestoredDraft(true);
      setDirty(true);
    }).catch(() => {});
    return () => {
      active = false;
    };
  }, [draftKey]);

  // Load authenticated model options when editing provider/model
  const modelTargetId =
    request.kind === "agentPreferences"
      ? request.target ?? snapshot.actor?.id ?? ""
      : snapshot.actor?.id ?? "";
  const modelOptionsState = getResource({ kind: "modelOptions", id: modelTargetId });
  useEffect(() => {
    if (
      snapshot.connected &&
      ["taskCreate", "taskProvider", "agentPreferences", "localPreferences"].includes(request.kind) &&
      modelTargetId
    ) {
      void loadResource({ kind: "modelOptions", id: modelTargetId });
    }
  }, [request.kind, modelTargetId, snapshot.connected]);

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
    setDraftSavedNotice(null);
  };
  const coordination = useCoordinationFields(request, projectId, markDirty);

  const persistDraft = async (): Promise<{ ok: true } | { ok: false; detail: string }> => {
    try {
      const draft: JSONObject = request.kind === "taskVerify"
        ? { reason, verifyDecision }
        : coordinationEditors.includes(request.kind)
          ? { reason, ...coordination.draft() }
          : { title, body, criteria, reason, ...coordination.draft() };
      if ((request.kind === "taskCreate" || request.kind === "taskEdit") &&
          priorityRank !== undefined && priorityRank !== initialRank) {
        draft.priority = priorityRank;
      }
      const res = await api.saveDraft(draftKey, draft);
      if (!res?.ok) {
        return { ok: false, detail: "local draft storage did not confirm the save" };
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, detail: formatDraftSaveError(err) };
    }
  };

  const buildDraftSaveFailureMessage = (detail: string, conflictBase: string | null): string => {
    if (conflictBase) {
      return `${conflictBase} Newer server content was preserved, but saving your local draft failed (${detail}). The editor stayed open so your edits are not lost — retry saving your draft before closing.`;
    }
    return `Could not save your local draft (${detail}). The editor stayed open so your edits are not lost — retry saving your draft before closing.`;
  };

  const buildConflictDraftSavedMessage = (conflictBase: string): string =>
    `${conflictBase} Newer server content was preserved and your draft is saved. Close to review the latest note, then reopen to continue.`;

  const handleCancel = () => {
    if (savingDraftRef.current || submittingRef.current || writing) return;
    if (dirty) {
      setConfirmDiscard(true);
    } else {
      closeEditor();
    }
  };

  const handleDiscardAndClose = async () => {
    if (savingDraftRef.current || submittingRef.current || writing) return;
    await api.deleteDraft(draftKey).catch(() => {});
    closeEditor();
  };

  const handleRetrySaveDraft = async () => {
    if (savingDraftRef.current || submittingRef.current || writing) return;
    savingDraftRef.current = true;
    setSavingDraft(true);
    setDraftSavedNotice(null);
    try {
      const draftRes = await persistDraft();
      if (!mountedRef.current) return;
      if (draftRes.ok) {
        setDraftSaveFailed(false);
        if (conflictBaseError) {
          setError(buildConflictDraftSavedMessage(conflictBaseError));
        } else {
          setError(null);
        }
        setDraftSavedNotice("Private draft saved locally.");
      } else {
        setDraftSaveFailed(true);
        setError(buildDraftSaveFailureMessage(draftRes.detail, conflictBaseError));
      }
    } finally {
      savingDraftRef.current = false;
      if (mountedRef.current) {
        setSavingDraft(false);
      }
    }
  };

  const handleKeepDraftAndClose = async () => {
    if (savingDraftRef.current || submittingRef.current || writing) return;
    savingDraftRef.current = true;
    setSavingDraft(true);
    setDraftSavedNotice(null);
    try {
      const draftRes = await persistDraft();
      if (!mountedRef.current) return;
      if (draftRes.ok) {
        setDraftSaveFailed(false);
        setConfirmDiscard(false);
        closeEditor();
      } else {
        setDraftSaveFailed(true);
        setConfirmDiscard(false);
        setError(buildDraftSaveFailureMessage(draftRes.detail, conflictBaseError));
      }
    } finally {
      savingDraftRef.current = false;
      if (mountedRef.current) {
        setSavingDraft(false);
      }
    }
  };

  const needsAcknowledgement = [
    "agentMode",
    "taskArchive",
    "taskStop",
    "taskWithdraw",
    "taskDismiss",
    "taskApprove",
    "taskVerify",
    "usageReset",
  ].includes(request.kind);

  const needsReason = ["noteEdit", "usageReset", "signInRequest", "taskStop", "taskArchive", "taskVerify", "projectRoutes", "taskDismiss", "taskApprove"].includes(
    request.kind,
  );

  const writeEligibility = getManualWriteEligibility(snapshot, {
    actionLabel: "Publishing",
    allowInAiMode: request.kind === "agentMode" || request.kind === "knowledgeEdit",
    requireFounder: ["agentMode", "usageReset", "signInRequest"].includes(request.kind),
  });

  const buildMutation = (): { mutation: Mutation; refresh: ReadQuery[] } => {
    const t = request.target ?? "";
    switch (request.kind) {
      case "taskCompletion":
      case "taskSupport":
      case "taskDismiss":
      case "taskInherit":
      case "projectRoutes":
        return coordination.build(reason.trim());
      case "taskCreate":
        return {
          mutation: {
            kind: "taskCreate",
            body: {
              title: title.trim(),
              project_id: projectId,
              priority: priorityRank ?? DEFAULT_TASK_PRIORITY_RANK,
              ...coordination.modeFields(),
              ...(provider ? { provider, model } : {}),
              description: body,
              acceptance_criteria: criteria,
            },
          },
          refresh: [{ kind: "tasks", limit: 200 }, { kind: "taskSummary" }],
        };
      case "taskEdit": {
        // Sending any specification field resets readiness, even if its value is unchanged.
        const changes: JSONObject = {};
        if (!init.support_for && title !== (asString(init.title) ?? "")) changes.title = title.trim();
        if (!init.support_for && body !== (asString(init.description) ?? "")) changes.description = body;
        if (!init.support_for && criteria !== (asString(init.acceptance_criteria) ?? "")) changes.acceptance_criteria = criteria;
        if (priorityRank !== undefined && priorityRank !== initialRank) changes.priority = priorityRank;
        if (Object.keys(changes).length === 0) throw new Error("Choose a change before publishing.");
        return {
          mutation: {
            kind: "taskChange",
            target: t,
            revision: request.revision,
            body: { kind: "edit", reason: "Updated task details in the task editor.", ...changes },
          },
          refresh: [{ kind: "task", id: t }, { kind: "tasks", limit: 200 }],
        };
      }
      case "taskAssign":
        if (missingSupporter) {
          throw new Error("Choose an eligible supporter for this project.");
        }
        return {
          mutation: {
            kind: "taskChange",
            target: t,
            revision: request.revision,
            body: {
              kind: "assign",
              agent_id: assigneeId,
              provider: asString(init.provider) ?? "",
              model: asString(init.model) ?? "",
              reason: "Updated task assignment in the task editor.",
            },
          },
          refresh: [{ kind: "task", id: t }, { kind: "tasks", limit: 200 }],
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
            body: { kind: "status", status, reason: "Updated task status in the task editor." },
          },
          refresh: [{ kind: "task", id: t }, { kind: "tasks", limit: 200 }, { kind: "taskSummary" }],
        };
      case "taskApprove": {
        const project = selectedProject;
        if (!project || init.project_epoch !== project.epoch || init.id !== t || request.revision !== init.revision ||
            !taskCoordinationAccess(init, snapshot.actor, project).approve) {
          throw new Error("Refresh the task and review project authority before approving.");
        }
        return {
          mutation: {
            kind: "taskChange", target: t, revision: request.revision,
            body: {
              kind: "approve", reason: reason.trim(), spec_generation: init.spec_generation,
              ...(snapshot.actor?.founder && { project_epoch: project.epoch }),
            },
          },
          refresh: [{ kind: "task", id: t }, { kind: "tasks", limit: 200 }],
        };
      }
      case "taskVerify": {
        const payload = buildTaskVerifyPayload({
          decision: verifyDecision,
          specGeneration: reviewedSpecGeneration,
          resultGeneration: reviewedResultGeneration,
          reason,
        });
        const refresh: ReadQuery[] = [
          { kind: "task", id: t },
          { kind: "discussion", id: t, limit: 50 },
          { kind: "taskHistory", id: t },
          { kind: "tasks", limit: 200 },
          { kind: "taskSummary" },
        ];
        const supportParentId = asString(asObject(init.support_for)?.task_id);
        if (supportParentId) {
          refresh.push({ kind: "task", id: supportParentId });
        }
        if (reviewedProjectId) {
          refresh.push({ kind: "tasks", project: reviewedProjectId, limit: 200 });
          refresh.push({ kind: "taskSummary", project: reviewedProjectId });
        }
        return {
          mutation: {
            kind: "taskChange",
            target: t,
            revision: request.revision,
            body: { ...payload },
          },
          refresh,
        };
      }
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
        if (replyTarget.hasParent && replyTarget.valid && replyTarget.parentId) {
          fields.parent_id = replyTarget.parentId;
        }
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
      case "noteEdit": {
        const noteScope = asString(init.scope) ?? scope;
        const noteTargetId = noteScope === "company" ? "" : (asString(init.target_id) ?? t);
        const noteBody: JSONObject = {
          scope: noteScope,
          content: body,
          reason: reason.trim(),
        };
        if (noteScope !== "company") {
          noteBody.target_id = noteTargetId;
        }
        const refreshTarget = noteScope === "company" ? undefined : noteTargetId;
        return {
          mutation: {
            kind: "noteSet",
            revision: request.revision,
            body: noteBody,
          },
          refresh: [
            { kind: "note", scope: noteScope, id: refreshTarget },
            { kind: "noteHistory", scope: noteScope, id: refreshTarget },
          ],
        };
      }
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
    if (!writeEligibility.eligible || writing || submittingRef.current || savingDraftRef.current) {
      return;
    }
    setError(null);
    setDraftSavedNotice(null);
    if (request.kind === "commentAdd" && !replyTarget.valid) {
      setError(replyTarget.error ?? INVALID_REPLY_PARENT_ERROR);
      return;
    }
    if (needsReason) {
      const reasonErr =
        request.kind === "noteEdit"
          ? validateNoteChangeReason(reason.trim())
          : !reason.trim()
            ? "A clear non-secret reason is required."
            : null;
      if (reasonErr) {
        setConfirmClearNote(false);
        setError(reasonErr);
        return;
      }
    }
    if (request.kind === "noteEdit" && !body.trim() && !bypassEmptyNote) {
      setConfirmClearNote(true);
      return;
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
    const fingerprint = JSON.stringify(mutation);
    const operationId =
      pendingOpRef.current && pendingOpRef.current.fingerprint === fingerprint
        ? pendingOpRef.current.operationId
        : createOperationId();
    pendingOpRef.current = { operationId, fingerprint };
    setConflictBaseError(null);
    setDraftSaveFailed(false);
    submittingRef.current = true;
    try {
      const res = await executeMutation(mutation, { operationId, draftKey, refreshQueries: refresh });
      if (!mountedRef.current) return;
      if (res.ok) {
        pendingOpRef.current = null;
        closeEditor();
      } else if (!res.ignoredBusy) {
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
        if (request.kind === "noteEdit" && res.code === "conflict") {
          const conflictBase = res.error ?? "Notes revision changed.";
          setConflictBaseError(conflictBase);
          setDirty(true);
          savingDraftRef.current = true;
          setSavingDraft(true);
          let draftRes: { ok: true } | { ok: false; detail: string };
          try {
            draftRes = await persistDraft();
          } finally {
            savingDraftRef.current = false;
            if (mountedRef.current) {
              setSavingDraft(false);
            }
          }
          if (!mountedRef.current) return;
          if (draftRes.ok) {
            setDraftSaveFailed(false);
            setError(buildConflictDraftSavedMessage(conflictBase));
          } else {
            setDraftSaveFailed(true);
            setError(buildDraftSaveFailureMessage(draftRes.detail, conflictBase));
          }
        } else {
          setError(res.error ?? "Failed to publish change.");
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
            {request.kind === "commentAdd" && replyTarget.hasParent && replyTarget.valid && replyTarget.parentId && (
              <div className="small muted" data-reply-parent-id={replyTarget.parentId}>
                Replying to comment <code className="inline-code">{formatDiscussionParentId(replyTarget.parentId)}</code>
              </div>
            )}
            {request.revision !== undefined && (
              <div className="small muted">Expected revision: {request.revision}</div>
            )}
          </div>
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            disabled={writing || savingDraft}
            onClick={handleCancel}
          >
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          {restoredDraft && (
            <div className="small" style={{ color: "var(--accent)" }}>
              Restored unpublished private draft for this identity.
            </div>
          )}
          {draftSavedNotice && (
            <div className="small" style={{ color: "var(--accent)" }}>
              {draftSavedNotice}
            </div>
          )}
          {request.kind === "noteEdit" &&
            restoredDraft &&
            asString(init.content) !== undefined &&
            asString(init.content) !== body && (
              <details className="card" style={{ padding: "8px 12px" }}>
                <summary className="small" style={{ cursor: "pointer", fontWeight: 600 }}>
                  Current server note (Rev {request.revision ?? 0})
                </summary>
                <pre className="small mono" style={{ whiteSpace: "pre-wrap", marginTop: 8 }}>
                  {asString(init.content) || "(empty)"}
                </pre>
              </details>
            )}
          {!writeEligibility.eligible && writeEligibility.reason && (
            <ErrorNotice message={writeEligibility.reason} />
          )}
          {request.kind === "commentAdd" && !replyTarget.valid && (
            <ErrorNotice message={replyTarget.error ?? INVALID_REPLY_PARENT_ERROR} />
          )}
          {error &&
            error !== writeEligibility.reason &&
            !(
              request.kind === "commentAdd" &&
              !replyTarget.valid &&
              error === (replyTarget.error ?? INVALID_REPLY_PARENT_ERROR)
            ) && <ErrorNotice message={error} />}
          {draftSaveFailed && (
            <div className="row" style={{ gap: 8 }}>
              <button
                type="button"
                className="btn btn-sm"
                disabled={writing || savingDraft}
                onClick={() => void handleRetrySaveDraft()}
              >
                {savingDraft ? "Saving draft..." : "Retry saving draft"}
              </button>
            </div>
          )}

          {!(request.kind === "taskEdit" && init.support_for) && ["taskCreate", "taskEdit", "projectCreate", "projectEdit", "knowledgeEdit", "publicationCreate", "publicationEdit", "workspaceBind"].includes(request.kind) && (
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

          {coordination.fields()}

          {request.kind === "taskApprove" && (
            <div className="card" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
              <strong>Specification v{asNumber(init.spec_generation)}</strong>
              <p>Assignee · {asString(agents.find((a) => a.id === init.assignee_id)?.name) ?? asString(init.assignee_id)}</p>
              <p>{asString(init.description)}</p>
              <strong>Acceptance criteria</strong>
              <p>{asString(init.acceptance_criteria)}</p>
              <span className="small muted">Readiness authorizes the current specification. Verification is a separate decision.</span>
            </div>
          )}

          {request.kind === "taskAssign" && (
            <div className="field-group">
              <label htmlFor="task-assignee" className="field-label">Assignee</label>
              <select
                id="task-assignee"
                className="select"
                value={missingSupporter ? "" : assigneeId}
                onChange={(e) => {
                  setAssigneeId(e.target.value);
                  markDirty();
                }}
              >
                {missingSupporter && <option value="">Choose a supporter</option>}
                {assignees.map((a) => (
                  <option key={asString(a.id)} value={asString(a.id)}>
                    {asString(a.name)} ({asString(a.mode)})
                  </option>
                ))}
              </select>
            </div>
          )}

          {request.kind === "taskStatus" && (
            <div className="field-group">
              <label htmlFor="task-status" className="field-label">Status</label>
              <select
                id="task-status"
                className="select"
                value={status}
                onChange={(e) => {
                  setStatus(e.target.value);
                  markDirty();
                }}
              >
                <option value="draft">Draft</option>
                <option value="backlogged">Backlog</option>
                <option value="todo">To Do</option>
                <option value="in-progress" disabled>In Progress</option>
                <option value="paused">Paused</option>
                <option value="completed" disabled>Awaiting Verification (Completed)</option>
                <option value="done" disabled>Done</option>
                <option value="cancelled">Cancelled</option>
                <option value="wont-do">Won&apos;t Do</option>
              </select>
            </div>
          )}

          {["taskCreate", "taskEdit"].includes(request.kind) && (
            <div className="field-group">
              <label htmlFor="task-priority" className="field-label">Priority</label>
              <select
                id="task-priority"
                className="select"
                value={priorityForRank(priorityRank)?.label ?? ""}
                onChange={(e) => {
                  setPriorityRank(TASK_PRIORITIES.find((p) => p.label === e.target.value)?.rank);
                  markDirty();
                }}
              >
                {initialRank === undefined && request.kind === "taskEdit" && <option value="">Keep existing</option>}
                {TASK_PRIORITIES.map((p) => <option key={p.label} value={p.label}>{p.title}</option>)}
              </select>
              {request.kind === "taskEdit" && init.support_for && (
                <span className="small muted">Changing priority here overrides the parent’s priority.</span>
              )}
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
                  onChange={(e) => {
                    setProvider(e.target.value);
                    setModel("");
                    markDirty();
                  }}
                >
                  {request.kind === "taskCreate" && <option value="">Use assignee preferences</option>}
                  <option value="copilot">Copilot</option>
                  <option value="codex">Codex</option>
                  <option value="antigravity">Antigravity CLI</option>
                  {request.kind !== "signInRequest" && <option value="local">Local (Ollama)</option>}
                </select>
              </div>
              {request.kind !== "signInRequest" && (request.kind !== "taskCreate" || provider) && (
                <div className="field-group" style={{ flex: 1 }}>
                  <label className="field-label">Authenticated Model Choice</label>
                  <select
                    className="select"
                    value={model}
                    onChange={(e) => {
                      setModel(e.target.value);
                      markDirty();
                    }}
                  >
                    <option value="">Provider session default</option>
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

          {request.kind === "taskVerify" && (
            <>
              <div className="card" style={{ padding: 12, background: "var(--bg-elevated)" }}>
                <div className="small muted">
                  Reviewing <strong>Spec v{reviewedSpecGeneration ?? "—"}</strong> ·{" "}
                  <strong>Result v{reviewedResultGeneration ?? "—"}</strong>
                  {request.revision !== undefined ? ` · Rev ${request.revision}` : ""}
                </div>
                {asString(reviewedResultObj?.summary) && (
                  <p className="small" style={{ margin: "6px 0 0" }}>
                    {asString(reviewedResultObj?.summary)}
                  </p>
                )}
              </div>

              <fieldset className="field-group" style={{ border: "none", padding: 0, margin: 0 }}>
                <legend className="field-label" style={{ marginBottom: 6 }}>
                  Verification decision
                </legend>
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <label
                    className="row small"
                    style={{
                      padding: 10,
                      borderRadius: 8,
                      border: `1px solid ${verifyDecision === "accept" ? "var(--accent)" : "var(--border)"}`,
                      background: "var(--bg-elevated)",
                      alignItems: "flex-start",
                      cursor: "pointer",
                    }}
                  >
                    <input
                      type="radio"
                      name="verifyDecision"
                      value="accept"
                      checked={verifyDecision === "accept"}
                      onChange={() => {
                        setVerifyDecision("accept");
                        markDirty();
                      }}
                    />
                    <span>
                      <strong>Accept result</strong>
                      <div className="small muted">
                        Marks this task done for Spec v{reviewedSpecGeneration ?? "—"} and Result v{reviewedResultGeneration ?? "—"}.
                      </div>
                    </span>
                  </label>
                  <label
                    className="row small"
                    style={{
                      padding: 10,
                      borderRadius: 8,
                      border: `1px solid ${verifyDecision === "rework" ? "var(--orange)" : "var(--border)"}`,
                      background: "var(--bg-elevated)",
                      alignItems: "flex-start",
                      cursor: "pointer",
                    }}
                  >
                    <input
                      type="radio"
                      name="verifyDecision"
                      value="rework"
                      checked={verifyDecision === "rework"}
                      onChange={() => {
                        setVerifyDecision("rework");
                        markDirty();
                      }}
                    />
                    <span>
                      <strong>Request rework</strong>
                      <div className="small muted">
                        Posts your rework feedback in discussion and reopens the task to todo.
                      </div>
                    </span>
                  </label>
                </div>
              </fieldset>
            </>
          )}

          {!(request.kind === "taskEdit" && init.support_for) && ![...coordinationEditors, "taskApprove", "taskAssign", "taskProvider", "taskStatus", "taskVerify", "agentMode", "agentPreferences", "localPreferences", "usageReset", "signInRequest", "workspaceBind", "taskRecurrence"].includes(request.kind) && (
            <div className="field-group">
              <label className="field-label" htmlFor="editor-content">
                {request.kind === "agentStatus" ? "Status text" : "Markdown content"}
              </label>
              <textarea
                id="editor-content"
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

          {["taskCreate", "taskEdit"].includes(request.kind) && !init.support_for && (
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

          {(needsReason || ["agentMode", "publicationEdit"].includes(request.kind)) && (
            <div className="field-group">
              <label
                className="field-label"
                htmlFor={request.kind === "taskVerify" ? "editor-reason-input" : "editor-reason"}
              >
                {request.kind === "taskVerify"
                  ? verifyDecision === "rework"
                    ? "Rework feedback (required)"
                    : "Verification reason (required)"
                  : `Non-secret reason ${needsReason ? "(required)" : "(optional)"}`}
              </label>
              {request.kind === "taskVerify" ? (
                <textarea
                  id="editor-reason-input"
                  className="textarea"
                  rows={4}
                  value={reason}
                  required={needsReason}
                  onChange={(e) => {
                    setReason(e.target.value);
                    markDirty();
                  }}
                  placeholder={
                    verifyDecision === "rework"
                      ? "Explain what needs rework before acceptance..."
                      : "Explain why this completed result satisfies the acceptance criteria..."
                  }
                />
              ) : (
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
              )}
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
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  disabled={writing || savingDraft}
                  onClick={() => void handleDiscardAndClose()}
                >
                  Discard
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={writing || savingDraft}
                  onClick={() => void handleKeepDraftAndClose()}
                >
                  {savingDraft ? "Saving draft..." : "Keep draft & close"}
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  disabled={writing || savingDraft}
                  onClick={() => setConfirmDiscard(false)}
                >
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
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  disabled={!writeEligibility.eligible || writing || savingDraft}
                  aria-busy={writing || undefined}
                  onClick={() => void handleSubmit(true)}
                >
                  {writing ? "Publishing..." : "Confirm clear"}
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={writing || savingDraft}
                  onClick={() => setConfirmClearNote(false)}
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
        </div>

        <div className="modal-footer">
          <button type="button" className="btn" disabled={writing || savingDraft} onClick={handleCancel}>
            Cancel
          </button>
          <button
            type="button"
            className="btn"
            disabled={writing || savingDraft}
            onClick={() => void handleKeepDraftAndClose()}
          >
            {savingDraft ? "Saving draft..." : "Keep draft & close"}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!writeEligibility.eligible || writing || savingDraft || !replyTarget.valid}
            aria-busy={writing || undefined}
            onClick={() => void handleSubmit(false)}
          >
            {writing
              ? "Publishing..."
              : request.kind === "taskVerify"
                ? verifyDecision === "rework"
                  ? "Request rework"
                  : "Accept result"
                : "Publish"}
          </button>
        </div>
      </div>
    </div>
  );
};
