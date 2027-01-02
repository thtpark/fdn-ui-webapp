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
import {
  buildRecurrenceChangeFromForm,
  COMMON_IANA_TIMEZONES,
  emptyRecurrenceFormState,
  evaluateRecurrenceDraft,
  extractValidWeekdaysForDisplay,
  formatRecurrenceRuleSummary,
  ISO_WEEKDAYS,
  parseTaskRecurrenceSnapshot,
  RECURRENCE_CADENCES,
  recurrenceRuleToFormState,
  type ParsedTaskRecurrenceSnapshot,
  type RecurrenceCadence,
  type RecurrenceFormState,
  type RecurrenceMissedPolicy,
} from "@shared/recurrence";
import { getManualWriteEligibility } from "@shared/writePolicy";
import { api } from "../api/client";
import { useApp } from "../state/AppContext";
import { ErrorNotice } from "./Common";

interface RecurrenceConflictState {
  message: string;
  staleRevision?: number;
  serverRevision?: number;
  serverRule?: JSONObject;
  snapshotUnavailable?: boolean;
  snapshotError?: string;
  reloading: boolean;
}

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
  const [assigneeId, setAssigneeId] = useState(
    asString(init.assignee_id) ?? snapshot.actor?.id ?? "",
  );
  const [status, setStatus] = useState(asString(init.status) ?? "todo");
  const [priority, setPriority] = useState(String(asNumber(init.priority) ?? 3));
  const [provider, setProvider] = useState(
    asString(init.provider) ?? asString(init.preferred_provider) ?? "copilot",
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
  const isRecurrenceEditor = request.kind === "taskRecurrence";
  const [expectedRevision, setExpectedRevision] = useState<number | undefined>(
    isRecurrenceEditor ? undefined : request.revision,
  );
  const [recurrenceSnapshotState, setRecurrenceSnapshotState] =
    useState<ParsedTaskRecurrenceSnapshot | null>(null);
  const recurrenceSnapshot = recurrenceSnapshotState?.snapshot ?? null;
  const [recurrenceSnapshotLoading, setRecurrenceSnapshotLoading] = useState(isRecurrenceEditor);
  const [recurrenceSnapshotError, setRecurrenceSnapshotError] = useState<string | null>(null);
  const [recurrenceForm, setRecurrenceForm] = useState<RecurrenceFormState>(() =>
    isRecurrenceEditor ? emptyRecurrenceFormState() : recurrenceRuleToFormState(undefined),
  );
  const [recurrenceConflict, setRecurrenceConflict] = useState<RecurrenceConflictState | null>(null);
  const [staleDraftNotice, setStaleDraftNotice] = useState<string | null>(null);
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
  const snapshotRequestSeqRef = useRef(0);
  const pendingOpRef = useRef<{ operationId: string; fingerprint: string } | null>(null);

  const loadOpenRecurrenceSnapshot = async () => {
    const seq = ++snapshotRequestSeqRef.current;
    const t = request.target ?? "";
    if (!t) {
      setRecurrenceSnapshotState(null);
      setExpectedRevision(undefined);
      setRecurrenceForm(emptyRecurrenceFormState());
      setRecurrenceSnapshotLoading(false);
      setRecurrenceSnapshotError("Task ID is missing; cannot load a consistent schedule snapshot.");
      return;
    }
    setRecurrenceSnapshotLoading(true);
    setRecurrenceSnapshotError(null);
    setError(null);
    const [freshTaskRes, draftRes] = await Promise.all([
      loadResource({ kind: "task", id: t }),
      api.getDraft(draftKey).catch(() => ({ ok: true, draft: null })),
    ]);
    if (!mountedRef.current || seq !== snapshotRequestSeqRef.current) return;
    if (freshTaskRes.failure !== undefined) {
      setRecurrenceSnapshotState(null);
      setExpectedRevision(undefined);
      setRecurrenceForm(emptyRecurrenceFormState());
      setRecurrenceSnapshotError(
        freshTaskRes.failure || "Could not load the current task snapshot from the server.",
      );
      setRecurrenceSnapshotLoading(false);
      return;
    }
    const parsed = parseTaskRecurrenceSnapshot(freshTaskRes.value, t);
    if (!parsed.ok) {
      setRecurrenceSnapshotState(null);
      setExpectedRevision(undefined);
      setRecurrenceForm(emptyRecurrenceFormState());
      setRecurrenceSnapshotError(parsed.error);
      setRecurrenceSnapshotLoading(false);
      return;
    }
    const snap = parsed.snapshot;
    const baseForm = parsed.form ?? recurrenceRuleToFormState(undefined);
    const draftEval = evaluateRecurrenceDraft(draftRes.draft, snap.revision, snap.taskId);
    setRecurrenceSnapshotState(parsed);
    setExpectedRevision(snap.revision);
    setRecurrenceSnapshotError(null);
    setRecurrenceSnapshotLoading(false);
    if (draftEval.status === "restore") {
      setRecurrenceForm({
        ...baseForm,
        ...draftEval.form,
        preservedTimezone: parsed.preservedTimezone,
      });
      setReason(draftEval.reason ?? "");
      setRestoredDraft(true);
      setStaleDraftNotice(null);
      setDirty(true);
    } else if (draftEval.status === "stale") {
      setRecurrenceForm(baseForm);
      setReason("");
      setRestoredDraft(false);
      setStaleDraftNotice(draftEval.message);
      setDirty(false);
    } else {
      setRecurrenceForm(baseForm);
      setReason("");
      setRestoredDraft(false);
      setStaleDraftNotice(null);
      setDirty(false);
    }
    userEditedRef.current = false;
  };

  // Load single atomic task snapshot + revision-checked draft for taskRecurrence
  useEffect(() => {
    if (!isRecurrenceEditor) return;
    void loadOpenRecurrenceSnapshot();
  }, [isRecurrenceEditor, request.target, draftKey]);

  // Restore saved private draft (non-recurrence editors)
  useEffect(() => {
    if (isRecurrenceEditor) return;
    let active = true;
    void api.getDraft(draftKey).then((res) => {
      if (!active || !res.draft || userEditedRef.current) return;
      const d = asObject(res.draft);
      if (!d) return;
      if (asString(d.title) !== undefined) setTitle(asString(d.title) ?? "");
      if (asString(d.body) !== undefined) setBody(asString(d.body) ?? "");
      if (asString(d.criteria) !== undefined) setCriteria(asString(d.criteria) ?? "");
      if (asString(d.reason) !== undefined) setReason(asString(d.reason) ?? "");
      if (d.verifyDecision === "accept" || d.verifyDecision === "rework") {
        setVerifyDecision(d.verifyDecision);
      }
      setRestoredDraft(true);
      setDirty(true);
    }).catch(() => {});
    return () => {
      active = false;
    };
  }, [draftKey, isRecurrenceEditor]);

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

  const updateRecurrenceField = <K extends keyof RecurrenceFormState>(
    field: K,
    value: RecurrenceFormState[K],
  ) => {
    setRecurrenceForm((prev) => ({ ...prev, [field]: value }));
    markDirty();
  };

  const recurrenceControlsDisabled =
    isRecurrenceEditor && (recurrenceSnapshotLoading || recurrenceSnapshot === null);
  const recurrencePublishBlocked =
    isRecurrenceEditor &&
    (recurrenceControlsDisabled ||
      expectedRevision === undefined ||
      recurrenceConflict !== null);

  const persistDraft = async (): Promise<{ ok: true } | { ok: false; detail: string }> => {
    try {
      if (request.kind === "taskRecurrence") {
        if (!recurrenceSnapshot) {
          return { ok: false, detail: "current task schedule snapshot is unavailable" };
        }
        const savedForm: JSONObject = {
          cadence: recurrenceForm.cadence,
          interval: recurrenceForm.interval,
          timezone: recurrenceForm.timezone,
          localTime: recurrenceForm.localTime,
          hourlyMinute: recurrenceForm.hourlyMinute,
          weekdaysText: recurrenceForm.weekdaysText,
          monthDay: recurrenceForm.monthDay,
          firstEligibleAt: recurrenceForm.firstEligibleAt,
          untilAt: recurrenceForm.untilAt,
          missedPolicy: recurrenceForm.missedPolicy,
          maxCatchUp: recurrenceForm.maxCatchUp,
          inheritReadiness: recurrenceForm.inheritReadiness,
          requirePriorTerminal: recurrenceForm.requirePriorTerminal,
          paused: recurrenceForm.paused,
        };
        if (recurrenceForm.effectiveFromAt !== undefined) {
          savedForm.effectiveFromAt = recurrenceForm.effectiveFromAt;
        }
        const res = await api.saveDraft(draftKey, {
          originalRevision: recurrenceSnapshot.revision,
          originalTaskId: recurrenceSnapshot.taskId,
          recurrenceForm: savedForm,
          reason,
        });
        if (!res?.ok) {
          return { ok: false, detail: "local draft storage did not confirm the save" };
        }
        return { ok: true };
      }
      const res = await api.saveDraft(
        draftKey,
        request.kind === "taskVerify"
          ? { reason, verifyDecision }
          : { title, body, criteria, reason },
      );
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
    if (savingDraftRef.current || submittingRef.current || writing || recurrenceControlsDisabled) return;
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
    if (savingDraftRef.current || submittingRef.current || writing || recurrenceControlsDisabled) return;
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
    "taskVerify",
    "usageReset",
  ].includes(request.kind);

  const needsReason = [
    "taskRecurrence",
    "noteEdit",
    "usageReset",
    "signInRequest",
    "taskStop",
    "taskArchive",
    "taskVerify",
  ].includes(request.kind);

  const writeEligibility = getManualWriteEligibility(snapshot, {
    actionLabel: "Publishing",
    allowInAiMode: request.kind === "agentMode" || request.kind === "knowledgeEdit",
    requireFounder: ["agentMode", "usageReset", "signInRequest"].includes(request.kind),
  });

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
      case "taskRecurrence": {
        if (!recurrenceSnapshot) {
          throw new Error("Current task schedule snapshot is unavailable.");
        }
        const built = buildRecurrenceChangeFromForm(recurrenceForm, reason, {
          preservedTimezone: recurrenceSnapshotState?.preservedTimezone,
        });
        if (!built.ok) {
          throw new Error(built.error);
        }
        return {
          mutation: {
            kind: "taskChange",
            target: t,
            revision: recurrenceSnapshot.revision,
            body: built.body as unknown as JSONObject,
          },
          refresh: [
            { kind: "task", id: t },
            { kind: "taskRecurrence", id: t },
            { kind: "taskOccurrences", id: t },
          ],
        };
      }
      case "taskReconcile":
        return {
          mutation: {
            kind: "taskChange",
            target: t,
            revision: expectedRevision,
            body: { kind: "recurrence-reconcile", reason: reason.trim() },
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

  const handleReloadLatestRecurrence = async () => {
    const t = request.target ?? "";
    if (!t) return;
    const seq = ++snapshotRequestSeqRef.current;
    setRecurrenceConflict((prev) => (prev ? { ...prev, reloading: true } : prev));
    const freshTaskRes = await loadResource({ kind: "task", id: t });
    if (!mountedRef.current || seq !== snapshotRequestSeqRef.current) return;
    if (freshTaskRes.failure !== undefined) {
      const loadFailure =
        freshTaskRes.failure || "Could not reload the latest task snapshot from the server.";
      setRecurrenceConflict((prev) =>
        prev
          ? {
              ...prev,
              reloading: false,
              snapshotUnavailable: true,
              snapshotError: loadFailure,
            }
          : prev,
      );
      return;
    }
    const parsed = parseTaskRecurrenceSnapshot(freshTaskRes.value, t);
    if (!parsed.ok) {
      setRecurrenceConflict((prev) =>
        prev
          ? {
              ...prev,
              reloading: false,
              snapshotUnavailable: true,
              snapshotError: parsed.error,
            }
          : prev,
      );
      return;
    }
    const snap = parsed.snapshot;
    setRecurrenceSnapshotState(parsed);
    setExpectedRevision(snap.revision);
    setRecurrenceForm(parsed.form ?? recurrenceRuleToFormState(undefined));
    setReason("");
    setRecurrenceConflict(null);
    setRecurrenceSnapshotError(null);
    setError(null);
    setRestoredDraft(false);
    setStaleDraftNotice(null);
    pendingOpRef.current = null;
    userEditedRef.current = false;
    setDirty(false);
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
    if (request.kind === "taskRecurrence") {
      if (recurrenceSnapshotLoading || !recurrenceSnapshot) {
        setError(
          "Current task schedule snapshot is unavailable. Reload the latest schedule before publishing.",
        );
        return;
      }
      if (recurrenceConflict) {
        setError("Reload the latest schedule before publishing so you do not overwrite a newer rule.");
        return;
      }
      const snapshotRevision = recurrenceSnapshot.revision;
      if (
        expectedRevision === undefined ||
        expectedRevision !== snapshotRevision ||
        !Number.isInteger(snapshotRevision) ||
        snapshotRevision < 1
      ) {
        setError("Expected task revision is unavailable. Reload the latest schedule before publishing.");
        return;
      }
      const built = buildRecurrenceChangeFromForm(recurrenceForm, reason, {
        preservedTimezone: recurrenceSnapshotState?.preservedTimezone,
      });
      if (!built.ok) {
        setError(built.error);
        return;
      }
      const t = request.target ?? "";
      const mutation: Mutation = {
        kind: "taskChange",
        target: t,
        revision: snapshotRevision,
        body: built.body as unknown as JSONObject,
      };
      const refresh: ReadQuery[] = [
        { kind: "task", id: t },
        { kind: "taskRecurrence", id: t },
        { kind: "taskOccurrences", id: t },
      ];
      const fingerprint = JSON.stringify(mutation);
      const operationId =
        pendingOpRef.current && pendingOpRef.current.fingerprint === fingerprint
          ? pendingOpRef.current.operationId
          : createOperationId();
      pendingOpRef.current = { operationId, fingerprint };
      submittingRef.current = true;
      try {
        const res = await executeMutation(mutation, { operationId, draftKey, refreshQueries: refresh });
        if (!mountedRef.current) return;
        if (res.ok) {
          pendingOpRef.current = null;
          closeEditor();
          return;
        }
        if (res.ignoredBusy) {
          return;
        }
        const errMsg = res.error ?? "Failed to publish recurring schedule.";
        const isConflict =
          res.code === "conflict" || (!res.code && /revision changed|conflict/i.test(errMsg));
        if (isConflict) {
          pendingOpRef.current = null;
          setError(errMsg);
          const seq = ++snapshotRequestSeqRef.current;
          setRecurrenceConflict({
            message: errMsg,
            staleRevision: snapshotRevision,
            reloading: true,
          });
          const freshTaskRes = await loadResource({ kind: "task", id: t });
          if (!mountedRef.current || seq !== snapshotRequestSeqRef.current) return;
          if (freshTaskRes.failure !== undefined) {
            setRecurrenceConflict({
              message: errMsg,
              staleRevision: snapshotRevision,
              snapshotUnavailable: true,
              snapshotError:
                freshTaskRes.failure || "Could not load the latest task snapshot from the server.",
              reloading: false,
            });
            return;
          }
          const parsedLatest = parseTaskRecurrenceSnapshot(freshTaskRes.value, t);
          if (!parsedLatest.ok) {
            setRecurrenceConflict({
              message: errMsg,
              staleRevision: snapshotRevision,
              snapshotUnavailable: true,
              snapshotError: parsedLatest.error,
              reloading: false,
            });
            return;
          }
          const latestSnap = parsedLatest.snapshot;
          setRecurrenceConflict({
            message: errMsg,
            staleRevision: snapshotRevision,
            serverRevision: latestSnap.revision,
            serverRule: latestSnap.rule,
            snapshotUnavailable: false,
            reloading: false,
          });
          return;
        }
        const definiteFailure =
          res.code !== undefined &&
          !isOutcomeUnknown({
            code: res.code,
            message: errMsg,
            retryable: res.retryable ?? false,
          });
        if (definiteFailure) {
          pendingOpRef.current = null;
        }
        setError(errMsg);
      } finally {
        submittingRef.current = false;
      }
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

  const displayRevision = isRecurrenceEditor ? expectedRevision : request.revision;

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
            {displayRevision !== undefined && (
              <div className="small muted">Expected revision: {displayRevision}</div>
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
                disabled={writing || savingDraft || recurrenceControlsDisabled}
                onClick={() => void handleRetrySaveDraft()}
              >
                {savingDraft ? "Saving draft..." : "Retry saving draft"}
              </button>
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
                <label className="field-label">Provider</label>
                <select
                  className="select"
                  value={provider}
                  onChange={(e) => {
                    setProvider(e.target.value);
                    setModel("");
                    markDirty();
                  }}
                >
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
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              {recurrenceSnapshotLoading && (
                <div className="card" data-testid="recurrence-snapshot-loading">
                  <div className="small muted">Loading latest task schedule snapshot...</div>
                </div>
              )}
              {!recurrenceSnapshotLoading && recurrenceSnapshot === null && (
                <div
                  className="card"
                  role="alert"
                  data-testid="recurrence-snapshot-error"
                  style={{ borderColor: "var(--orange)" }}
                >
                  <strong>Current schedule snapshot unavailable</strong>
                  <p className="small muted" style={{ margin: "6px 0" }}>
                    {recurrenceSnapshotError ??
                      "Could not load a consistent task revision and recurring schedule from the server. Publishing is disabled until a valid snapshot is loaded."}
                  </p>
                  <div className="row wrap">
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      onClick={() => void loadOpenRecurrenceSnapshot()}
                    >
                      Reload latest schedule
                    </button>
                  </div>
                </div>
              )}
              {staleDraftNotice && (
                <div
                  className="card"
                  role="status"
                  data-testid="recurrence-stale-draft-notice"
                  style={{ borderColor: "var(--orange)" }}
                >
                  <strong>Saved draft ignored</strong>
                  <p className="small muted" style={{ margin: "6px 0" }}>
                    {staleDraftNotice}
                  </p>
                  <div className="row wrap">
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => {
                        void api.deleteDraft(draftKey).catch(() => {});
                        setStaleDraftNotice(null);
                      }}
                    >
                      Discard stale draft
                    </button>
                  </div>
                </div>
              )}
              {recurrenceSnapshot?.reconcileRequired && (
                <ErrorNotice message="This restored recurring template requires schedule reconciliation before replacing its rule." />
              )}
              {recurrenceConflict && (
                <div
                  className="card"
                  role="alert"
                  data-testid="recurrence-conflict-banner"
                  style={{ borderColor: "var(--orange)" }}
                >
                  <strong>Schedule conflict — newer rule on server</strong>
                  <p className="small muted" style={{ margin: "6px 0" }}>
                    This task changed while you were editing (opened at revision{" "}
                    {recurrenceConflict.staleRevision ?? expectedRevision}
                    {recurrenceConflict.serverRevision !== undefined
                      ? `, current server revision ${recurrenceConflict.serverRevision}`
                      : ""}
                    ). Your changes were not applied and the newer rule was not replaced.
                  </p>
                  {recurrenceConflict.reloading ? (
                    <div className="small muted">Loading latest server schedule...</div>
                  ) : recurrenceConflict.snapshotUnavailable ? (
                    <div className="small muted" style={{ marginBottom: 8 }}>
                      {recurrenceConflict.snapshotError ??
                        "Could not load a consistent task snapshot from the server. Retry reload before publishing."}
                    </div>
                  ) : recurrenceConflict.serverRevision !== undefined ? (
                    <div className="small" style={{ marginBottom: 8 }}>
                      <strong>Current server rule:</strong>{" "}
                      <span>{formatRecurrenceRuleSummary(recurrenceConflict.serverRule)}</span>
                    </div>
                  ) : null}
                  <div className="row wrap">
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={recurrenceConflict.reloading}
                      onClick={() => void handleReloadLatestRecurrence()}
                    >
                      {recurrenceConflict.reloading ? "Reloading..." : "Reload latest schedule"}
                    </button>
                  </div>
                </div>
              )}

              <fieldset
                disabled={recurrenceControlsDisabled}
                style={{ border: 0, padding: 0, margin: 0, display: "flex", flexDirection: "column", gap: 12 }}
              >

              <div className="row" style={{ gap: 12 }}>
                <div className="field-group" style={{ flex: 1 }}>
                  <label className="field-label" htmlFor="recurrence-cadence">
                    Cadence
                  </label>
                  <select
                    id="recurrence-cadence"
                    className="select"
                    value={recurrenceForm.cadence}
                    onChange={(e) =>
                      updateRecurrenceField("cadence", e.target.value as RecurrenceCadence)
                    }
                  >
                    {RECURRENCE_CADENCES.map((c) => (
                      <option key={c.value} value={c.value}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="field-group" style={{ flex: 1 }}>
                  <label className="field-label" htmlFor="recurrence-interval">
                    Interval (every N{" "}
                    {RECURRENCE_CADENCES.find((c) => c.value === recurrenceForm.cadence)?.unit ?? "period"}
                    (s), 1-366)
                  </label>
                  <input
                    id="recurrence-interval"
                    className="input"
                    type="text"
                    inputMode="numeric"
                    value={recurrenceForm.interval}
                    onChange={(e) => updateRecurrenceField("interval", e.target.value)}
                    placeholder="1"
                  />
                </div>
              </div>

              <div className="row" style={{ gap: 12 }}>
                <div className="field-group" style={{ flex: 1 }}>
                  <label className="field-label" htmlFor="recurrence-timezone">
                    Timezone (IANA)
                  </label>
                  <input
                    id="recurrence-timezone"
                    className="input"
                    list="recurrence-timezone-options"
                    value={recurrenceForm.timezone}
                    onChange={(e) => updateRecurrenceField("timezone", e.target.value)}
                    placeholder="UTC or America/Los_Angeles"
                  />
                  <datalist id="recurrence-timezone-options">
                    {COMMON_IANA_TIMEZONES.map((tz) => (
                      <option key={tz} value={tz} />
                    ))}
                  </datalist>
                  {recurrenceSnapshotState?.browserUnsupportedTimezone &&
                    recurrenceSnapshotState.preservedTimezone &&
                    recurrenceForm.timezone.trim() === recurrenceSnapshotState.preservedTimezone && (
                      <div className="small muted" data-testid="recurrence-preserved-timezone-note">
                        Server timezone &quot;{recurrenceSnapshotState.preservedTimezone}&quot; is not in this browser&apos;s timezone list and will be preserved unchanged.
                      </div>
                    )}
                </div>

                {recurrenceForm.cadence === "hourly" ? (
                  <div className="field-group" style={{ flex: 1 }}>
                    <label className="field-label" htmlFor="recurrence-minute">
                      Minute past hour (0-59)
                    </label>
                    <input
                      id="recurrence-minute"
                      className="input"
                      type="text"
                      inputMode="numeric"
                      value={recurrenceForm.hourlyMinute}
                      onChange={(e) => updateRecurrenceField("hourlyMinute", e.target.value)}
                      placeholder="0"
                    />
                  </div>
                ) : (
                  <div className="field-group" style={{ flex: 1 }}>
                    <label className="field-label" htmlFor="recurrence-local-time">
                      Local time (24h HH:MM)
                    </label>
                    <input
                      id="recurrence-local-time"
                      className="input"
                      type="text"
                      value={recurrenceForm.localTime}
                      onChange={(e) => updateRecurrenceField("localTime", e.target.value)}
                      placeholder="09:00"
                    />
                  </div>
                )}
              </div>

              {recurrenceForm.cadence === "weekly" && (
                <div className="field-group">
                  <span className="field-label">Weekdays (ISO 1=Mon..7=Sun)</span>
                  <div className="row wrap" style={{ gap: 8, marginBottom: 8 }}>
                    {ISO_WEEKDAYS.map((day) => {
                      const activeDays = extractValidWeekdaysForDisplay(recurrenceForm.weekdaysText);
                      const checked = activeDays.includes(day.value);
                      return (
                        <label key={day.value} className="row small" style={{ gap: 4 }}>
                          <input
                            type="checkbox"
                            checked={checked}
                            aria-label={`${day.label} (${day.value})`}
                            onChange={() => {
                              const next = checked
                                ? activeDays.filter((d) => d !== day.value)
                                : [...activeDays, day.value].sort((a, b) => a - b);
                              updateRecurrenceField("weekdaysText", next.join(", "));
                            }}
                          />
                          {day.short}
                        </label>
                      );
                    })}
                  </div>
                  <label className="field-label" htmlFor="recurrence-weekdays">
                    ISO weekdays (1=Mon..7=Sun)
                  </label>
                  <input
                    id="recurrence-weekdays"
                    className="input"
                    type="text"
                    value={recurrenceForm.weekdaysText}
                    onChange={(e) => updateRecurrenceField("weekdaysText", e.target.value)}
                    placeholder="1, 3, 5"
                  />
                </div>
              )}

              {recurrenceForm.cadence === "monthly" && (
                <div className="field-group">
                  <label className="field-label" htmlFor="recurrence-month-day">
                    Day of month (1-31)
                  </label>
                  <input
                    id="recurrence-month-day"
                    className="input"
                    type="text"
                    inputMode="numeric"
                    value={recurrenceForm.monthDay}
                    onChange={(e) => updateRecurrenceField("monthDay", e.target.value)}
                    placeholder="1"
                  />
                  <div className="small muted">Days 29-31 clamp to the last day of shorter months.</div>
                </div>
              )}

              <div className="row" style={{ gap: 12 }}>
                <div className="field-group" style={{ flex: 1 }}>
                  <label className="field-label" htmlFor="recurrence-missed-policy">
                    Missed periods
                  </label>
                  <select
                    id="recurrence-missed-policy"
                    className="select"
                    value={recurrenceForm.missedPolicy}
                    onChange={(e) => {
                      const next = e.target.value as RecurrenceMissedPolicy;
                      setRecurrenceForm((prev) => ({
                        ...prev,
                        missedPolicy: next,
                        maxCatchUp: next === "catch-up" && !prev.maxCatchUp.trim() ? "1" : prev.maxCatchUp,
                      }));
                      markDirty();
                    }}
                  >
                    <option value="skip">Skip missed periods</option>
                    <option value="catch-up">Catch up missed periods</option>
                  </select>
                </div>
                {recurrenceForm.missedPolicy === "catch-up" && (
                  <div className="field-group" style={{ flex: 1 }}>
                    <label className="field-label" htmlFor="recurrence-max-catch-up">
                      Max catch-up periods (1-32)
                    </label>
                    <input
                      id="recurrence-max-catch-up"
                      className="input"
                      type="text"
                      inputMode="numeric"
                      value={recurrenceForm.maxCatchUp}
                      onChange={(e) => updateRecurrenceField("maxCatchUp", e.target.value)}
                      placeholder="1"
                    />
                  </div>
                )}
              </div>

              <div className="row" style={{ gap: 12 }}>
                <div className="field-group" style={{ flex: 1 }}>
                  <label className="field-label" htmlFor="recurrence-first-eligible">
                    First eligible (UTC ISO or Unix seconds)
                  </label>
                  <input
                    id="recurrence-first-eligible"
                    className="input"
                    type="text"
                    value={recurrenceForm.firstEligibleAt}
                    onChange={(e) => updateRecurrenceField("firstEligibleAt", e.target.value)}
                    placeholder="2026-12-18T00:00:00Z"
                  />
                </div>
                <div className="field-group" style={{ flex: 1 }}>
                  <label className="field-label" htmlFor="recurrence-until">
                    Until (UTC, optional)
                  </label>
                  <input
                    id="recurrence-until"
                    className="input"
                    type="text"
                    value={recurrenceForm.untilAt}
                    onChange={(e) => updateRecurrenceField("untilAt", e.target.value)}
                    placeholder="Leave blank for no end"
                  />
                </div>
              </div>

              <div className="row wrap" style={{ gap: 16 }}>
                <label className="row small">
                  <input
                    type="checkbox"
                    checked={recurrenceForm.inheritReadiness}
                    onChange={(e) => updateRecurrenceField("inheritReadiness", e.target.checked)}
                  />
                  Inherit parent readiness
                </label>
                <label className="row small">
                  <input
                    type="checkbox"
                    checked={recurrenceForm.requirePriorTerminal}
                    onChange={(e) => updateRecurrenceField("requirePriorTerminal", e.target.checked)}
                  />
                  Require prior occurrence terminal
                </label>
                <label className="row small">
                  <input
                    type="checkbox"
                    checked={recurrenceForm.paused}
                    onChange={(e) => updateRecurrenceField("paused", e.target.checked)}
                  />
                  Paused
                </label>
              </div>
              </fieldset>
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

          {!["taskAssign", "taskProvider", "taskStatus", "taskVerify", "agentMode", "agentPreferences", "localPreferences", "usageReset", "signInRequest", "workspaceBind", "taskRecurrence"].includes(request.kind) && (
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
                  disabled={recurrenceControlsDisabled}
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
                  disabled={writing || savingDraft || recurrenceControlsDisabled}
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
            disabled={writing || savingDraft || recurrenceControlsDisabled}
            onClick={() => void handleKeepDraftAndClose()}
          >
            {savingDraft ? "Saving draft..." : "Keep draft & close"}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={
              !writeEligibility.eligible ||
              writing ||
              savingDraft ||
              !replyTarget.valid ||
              recurrencePublishBlocked
            }
            aria-busy={writing || undefined}
            title={
              request.kind === "taskRecurrence" && recurrenceConflict !== null
                ? "Reload latest schedule before publishing"
                : recurrenceControlsDisabled
                  ? "Current task schedule snapshot is unavailable"
                  : undefined
            }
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
