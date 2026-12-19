import React, { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import type { EditorRequest, JSONObject, Mutation, ReadQuery } from "@shared/types";
import { asArray, asBool, asNumber, asObject, asString, isOutcomeUnknown } from "@shared/types";
import { buildTaskCreatePayload } from "@shared/commands";
import { api } from "../api/client";
import { useApp } from "../state/AppContext";
import { ErrorNotice } from "./Common";

function createClientOperationId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return `ui_${globalThis.crypto.randomUUID()}`;
  }
  return `ui_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

interface UncertainOperation {
  operationId: string;
  fingerprint: string;
}

function upsertUncertainOp(
  list: UncertainOperation[],
  entry: UncertainOperation,
): UncertainOperation[] {
  return [
    ...list.filter(
      (item) =>
        item.fingerprint !== entry.fingerprint && item.operationId !== entry.operationId,
    ),
    entry,
  ];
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
    proposals,
    snapshot,
    manualAvailable,
    writing,
    getResource,
    loadResource,
    section,
    navigate,
    setSelectedTaskId,
  } = useApp();

  const init = request.initial ?? {};
  const draftKey = request.draftKey ?? `${request.kind}:${request.target ?? "new"}`;
  const firstActiveProject = projects.find((p) => !asBool(p.archived)) ?? projects[0];

  const [title, setTitle] = useState(asString(init.title) ?? asString(init.name) ?? "");
  const [body, setBody] = useState(
    asString(init.description) ?? asString(init.body) ?? asString(init.content) ?? asString(init.text) ?? "",
  );
  const [criteria, setCriteria] = useState(asString(init.acceptance_criteria) ?? "");
  const [projectId, setProjectId] = useState(
    asString(init.project_id) ?? asString(firstActiveProject?.id) ?? "",
  );
  const [assigneeId, setAssigneeId] = useState(
    asString(init.assignee_id) ?? snapshot.actor?.id ?? "",
  );
  const [status, setStatus] = useState(asString(init.status) ?? "todo");
  const [priority, setPriority] = useState(
    String(asNumber(init.priority) ?? (request.kind === "taskCreate" ? 2 : 3)),
  );
  const [provider, setProvider] = useState(
    request.kind === "taskCreate"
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
  const [restoredDraft, setRestoredDraft] = useState(false);
  const [uncertainOps, setUncertainOps] = useState<UncertainOperation[]>([]);
  const uncertainOpsRef = useRef<UncertainOperation[]>([]);
  const submittingRef = useRef(false);

  const selectedProject = projects.find((p) => asString(p.id) === projectId);
  const projectDelegates = (asArray(selectedProject?.delegates) ?? [])
    .map((d) => asString(d) ?? "")
    .filter(Boolean);
  const hasCreateProviderAuthority =
    snapshot.actor?.founder === true ||
    (!!snapshot.actor?.id && projectDelegates.includes(snapshot.actor.id));

  // Default to the first active project once project list finishes loading
  useEffect(() => {
    if (request.kind === "taskCreate" && !projectId && projects.length > 0) {
      const active = projects.find((p) => !asBool(p.archived)) ?? projects[0];
      const nextId = asString(active?.id);
      if (nextId) setProjectId(nextId);
    }
  }, [request.kind, projectId, projects]);

  // Clear provider/model override on taskCreate when actor lacks authority on the chosen project
  useEffect(() => {
    if (request.kind === "taskCreate" && !hasCreateProviderAuthority && (provider || model)) {
      setProvider("");
      setModel("");
    }
  }, [request.kind, hasCreateProviderAuthority, provider, model]);

  // Restore saved private draft
  useEffect(() => {
    let active = true;
    void api.getDraft(draftKey).then((res) => {
      if (!active || !res.draft) return;
      const d = asObject(res.draft);
      if (!d) return;
      if (asString(d.title) !== undefined) setTitle(asString(d.title) ?? "");
      if (asString(d.body) !== undefined) setBody(asString(d.body) ?? "");
      if (asString(d.criteria) !== undefined) setCriteria(asString(d.criteria) ?? "");
      if (asString(d.reason) !== undefined) setReason(asString(d.reason) ?? "");
      if (request.kind === "taskCreate") {
        if (asString(d.projectId)) setProjectId(asString(d.projectId) ?? "");
        if (asString(d.priority) !== undefined) setPriority(asString(d.priority) ?? "2");
        if (asString(d.provider) !== undefined) setProvider(asString(d.provider) ?? "");
        if (asString(d.model) !== undefined) setModel(asString(d.model) ?? "");
      }
      const restoredOps: UncertainOperation[] = [];
      const savedOps = asArray(d.pendingOps);
      if (savedOps) {
        for (const item of savedOps) {
          const obj = asObject(item);
          const opId = asString(obj?.operationId);
          const fp = asString(obj?.fingerprint);
          if (opId && fp) {
            restoredOps.push({ operationId: opId, fingerprint: fp });
          }
        }
      }
      const savedOp = asObject(d.pendingOp);
      const savedOpId = asString(savedOp?.operationId);
      const savedFp = asString(savedOp?.fingerprint);
      if (savedOpId && savedFp) {
        restoredOps.push({ operationId: savedOpId, fingerprint: savedFp });
      }
      if (restoredOps.length > 0) {
        let merged = uncertainOpsRef.current;
        for (const op of restoredOps) {
          merged = upsertUncertainOp(merged, op);
        }
        uncertainOpsRef.current = merged;
        setUncertainOps(merged);
      }
      setRestoredDraft(true);
      setDirty(true);
    }).catch(() => {});
    return () => {
      active = false;
    };
  }, [draftKey, request.kind]);

  // Load authenticated model options when editing provider/model
  const modelTargetId =
    request.kind === "agentPreferences"
      ? request.target ?? snapshot.actor?.id ?? ""
      : snapshot.actor?.id ?? "";
  const modelOptionsState = getResource({ kind: "modelOptions", id: modelTargetId });
  useEffect(() => {
    const shouldLoadModelOptions =
      request.kind === "taskCreate"
        ? hasCreateProviderAuthority
        : ["taskProvider", "agentPreferences", "localPreferences"].includes(request.kind);
    if (shouldLoadModelOptions && modelTargetId) {
      void loadResource({ kind: "modelOptions", id: modelTargetId });
    }
  }, [request.kind, hasCreateProviderAuthority, modelTargetId]);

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

  const markDirty = () => setDirty(true);

  const saveDraftNow = async (ops: UncertainOperation[] = uncertainOpsRef.current) => {
    const draftPayload: JSONObject = { title, body, criteria, reason };
    if (request.kind === "taskCreate") {
      draftPayload.projectId = projectId;
      draftPayload.priority = priority;
      draftPayload.provider = provider;
      draftPayload.model = model;
    }
    if (ops.length > 0) {
      const latest = ops[ops.length - 1];
      draftPayload.pendingOp = {
        operationId: latest.operationId,
        fingerprint: latest.fingerprint,
      };
      if (ops.length > 1) {
        draftPayload.pendingOps = ops.map((op) => ({
          operationId: op.operationId,
          fingerprint: op.fingerprint,
        }));
      }
    }
    await api.saveDraft(draftKey, draftPayload);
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

  const needsReason = ["usageReset", "signInRequest", "taskStop", "taskArchive"].includes(
    request.kind,
  );

  const modeAllowed =
    request.kind === "agentMode" || request.kind === "knowledgeEdit" ? true : manualAvailable;

  const buildMutation = (): { mutation: Mutation; refresh: ReadQuery[] } => {
    const t = request.target ?? "";
    switch (request.kind) {
      case "taskCreate": {
        const built = buildTaskCreatePayload({
          projectId,
          title,
          description: body,
          acceptanceCriteria: criteria,
          priority,
          provider: hasCreateProviderAuthority ? provider : "",
          model: hasCreateProviderAuthority && provider ? model : "",
        });
        const refresh: ReadQuery[] = [{ kind: "tasks", limit: 200 }, { kind: "taskSummary" }];
        if (projectId) {
          refresh.push({ kind: "tasks", project: projectId, limit: 200 });
          refresh.push({ kind: "taskSummary", project: projectId });
        }
        return {
          mutation: {
            kind: "taskCreate",
            body: built.ok ? built.body : {},
          },
          refresh,
        };
      }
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

  const currentTaskCreateResult =
    request.kind === "taskCreate"
      ? buildTaskCreatePayload({
          projectId,
          title,
          description: body,
          acceptanceCriteria: criteria,
          priority,
          provider: hasCreateProviderAuthority ? provider : "",
          model: hasCreateProviderAuthority && provider ? model : "",
        })
      : null;

  const currentMutationFingerprint = (() => {
    if (request.kind === "taskCreate" && currentTaskCreateResult && !currentTaskCreateResult.ok) {
      return null;
    }
    return JSON.stringify(buildMutation().mutation);
  })();

  const matchingUncertainOp: UncertainOperation | null = (() => {
    if (!currentMutationFingerprint) return null;
    const localMatch = uncertainOps.find((op) => op.fingerprint === currentMutationFingerprint);
    if (localMatch) return localMatch;
    const proposalMatch = proposals.find(
      (p) =>
        (p.state === "uncertain" || p.state === "sending") &&
        JSON.stringify(p.mutation) === currentMutationFingerprint,
    );
    return proposalMatch
      ? { operationId: proposalMatch.id, fingerprint: currentMutationFingerprint }
      : null;
  })();

  const displayedUncertainOp =
    matchingUncertainOp ?? uncertainOps[uncertainOps.length - 1] ?? null;

  const isExactUncertainRetry = matchingUncertainOp !== null;

  const handleSubmit = async (bypassEmptyNote = false) => {
    if (submittingRef.current) return;
    setError(null);
    if (request.kind === "noteEdit" && !body.trim() && !bypassEmptyNote) {
      setConfirmClearNote(true);
      return;
    }
    if (request.kind === "taskCreate") {
      const built = buildTaskCreatePayload({
        projectId,
        title,
        description: body,
        acceptanceCriteria: criteria,
        priority,
        provider: hasCreateProviderAuthority ? provider : "",
        model: hasCreateProviderAuthority && provider ? model : "",
      });
      if (!built.ok) {
        setError(built.error);
        return;
      }
    }
    if (needsReason && !reason.trim()) {
      setError("A clear non-secret reason is required.");
      return;
    }
    if (needsAcknowledgement && !acknowledged) {
      setError("Please confirm the acknowledgement checkbox before publishing.");
      return;
    }
    const { mutation, refresh } = buildMutation();
    const fingerprint = JSON.stringify(mutation);
    const localPrior = uncertainOpsRef.current.find((op) => op.fingerprint === fingerprint);
    const proposalPrior = proposals.find(
      (p) =>
        (p.state === "uncertain" || p.state === "sending") &&
        JSON.stringify(p.mutation) === fingerprint,
    );
    const priorUncertain: UncertainOperation | null =
      localPrior ?? (proposalPrior ? { operationId: proposalPrior.id, fingerprint } : null);
    const operationId = priorUncertain?.operationId ?? createClientOperationId();

    submittingRef.current = true;
    try {
      const res = await executeMutation(mutation, { operationId, draftKey, refreshQueries: refresh });
      if (res.ok) {
        const remaining = uncertainOpsRef.current.filter(
          (op) => op.fingerprint !== fingerprint && op.operationId !== operationId,
        );
        uncertainOpsRef.current = remaining;
        setUncertainOps(remaining);
        if (request.kind === "taskCreate") {
          const createdId = asString(asObject(res.result)?.id);
          if (createdId) {
            setSelectedTaskId(createdId);
            void loadResource({ kind: "task", id: createdId });
            if (section !== "tasks") {
              navigate("tasks", { taskId: createdId });
            }
          }
        }
        closeEditor();
      } else {
        const currentAttemptDefinitivelyRejected =
          res.proposalState === "rejected" ||
          (res.proposalState === undefined &&
            res.errorCode !== undefined &&
            !isOutcomeUnknown({ code: res.errorCode, message: res.error ?? "", retryable: false }));
        if (priorUncertain) {
          // A prior submission with this operation ID had an uncertain outcome and may already have
          // committed on Foundation. Preserve the original operation ID across subsequent rejections
          // that do not resolve the first request's outcome (such as write-policy denials).
          const nextOps = upsertUncertainOp(uncertainOpsRef.current, priorUncertain);
          uncertainOpsRef.current = nextOps;
          setUncertainOps(nextOps);
          void saveDraftNow(nextOps).catch(() => {});
        } else if (!currentAttemptDefinitivelyRejected) {
          const retainedOpId = res.operationId ?? operationId;
          const nextOps = upsertUncertainOp(uncertainOpsRef.current, {
            operationId: retainedOpId,
            fingerprint,
          });
          uncertainOpsRef.current = nextOps;
          setUncertainOps(nextOps);
          void saveDraftNow(nextOps).catch(() => {});
        }
        setError(res.error ?? "Failed to publish change.");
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
              Restored unpublished private draft for this identity.
            </div>
          )}
          {!modeAllowed && (
            <ErrorNotice message="Publishing requires connected Manual mode. Switch to Manual mode in Agent details first." />
          )}
          {error && <ErrorNotice message={error} />}
          {displayedUncertainOp && (
            <div className="card small" style={{ borderColor: "var(--orange)", padding: "10px 12px" }}>
              {isExactUncertainRetry ? (
                <span>
                  The previous submission outcome was uncertain. Click <strong>Retry publish</strong>{" "}
                  to replay operation <code className="inline-code">{displayedUncertainOp.operationId}</code>{" "}
                  without creating a duplicate record.
                </span>
              ) : (
                <span>
                  Earlier operation <code className="inline-code">{displayedUncertainOp.operationId}</code>{" "}
                  had an uncertain outcome and remains retained in Diagnostics. Publishing modified
                  fields will send a separate request.
                </span>
              )}
            </div>
          )}

          {["taskCreate", "taskEdit", "projectCreate", "projectEdit", "knowledgeEdit", "publicationCreate", "publicationEdit", "workspaceBind"].includes(request.kind) && (
            <div className="field-group">
              <label className="field-label" htmlFor="editor-title">
                {request.kind === "workspaceBind" ? "Local workspace absolute path" : "Title / Name"}
              </label>
              <input
                id="editor-title"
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
              <label className="field-label" htmlFor="editor-project">Project</label>
              <select
                id="editor-project"
                className="select"
                value={projectId}
                onChange={(e) => {
                  setProjectId(e.target.value);
                  markDirty();
                }}
              >
                {projects.map((p) => {
                  const id = asString(p.id) ?? "";
                  const isArchived = asBool(p.archived) === true;
                  return (
                    <option key={id} value={id} disabled={request.kind === "taskCreate" && isArchived}>
                      {asString(p.name)}{isArchived ? " (archived)" : ""}
                    </option>
                  );
                })}
              </select>
            </div>
          )}

          {request.kind === "taskCreate" && (
            <div
              className="card small"
              data-testid="task-create-initial-state-note"
              style={{ padding: "10px 12px", background: "var(--bg-elevated)" }}
            >
              {projectId === "project_adhoc" ? (
                <span>
                  <strong>Initial state:</strong> Adhoc tasks start in <strong>To Do</strong> and
                  are assigned to you automatically.
                </span>
              ) : (
                <span>
                  <strong>Initial state:</strong> New tasks start in <strong>Draft</strong> and
                  unassigned. After creating the task, use <strong>Assign</strong> and{" "}
                  <strong>Status</strong> on the task detail view to assign an agent and move it to{" "}
                  <strong>To Do</strong>.
                </span>
              )}
            </div>
          )}

          {request.kind === "taskAssign" && (
            <div className="field-group">
              <label className="field-label" htmlFor="editor-assignee">Assignee</label>
              <select
                id="editor-assignee"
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

          {request.kind === "taskStatus" && (
            <div className="field-group">
              <label className="field-label" htmlFor="editor-status">Status</label>
              <select
                id="editor-status"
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
              <label className="field-label" htmlFor="editor-priority">Priority (1 highest - 4 lowest)</label>
              <input
                id="editor-priority"
                className="input"
                type="number"
                min={1}
                max={4}
                step={1}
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

          {((request.kind === "taskCreate" && hasCreateProviderAuthority) ||
            ["taskProvider", "agentPreferences", "localPreferences", "signInRequest"].includes(request.kind)) && (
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
                  {request.kind === "taskCreate" && (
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
                    value={model}
                    disabled={request.kind === "taskCreate" && !provider}
                    onChange={(e) => {
                      setModel(e.target.value);
                      markDirty();
                    }}
                  >
                    <option value="">
                      {request.kind === "taskCreate" && !provider
                        ? "Inherit worker default"
                        : "Provider session default"}
                    </option>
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
              <label className="field-label" htmlFor="editor-body">
                {request.kind === "agentStatus"
                  ? "Status text"
                  : ["taskCreate", "taskEdit"].includes(request.kind)
                    ? "Description"
                    : "Markdown content"}
              </label>
              <textarea
                id="editor-body"
                className="textarea"
                rows={6}
                value={body}
                onChange={(e) => {
                  setBody(e.target.value);
                  markDirty();
                }}
                placeholder={
                  ["taskCreate", "taskEdit"].includes(request.kind)
                    ? "Describe what will be done and why (Markdown)..."
                    : "Write Markdown content..."
                }
              />
            </div>
          )}

          {["taskCreate", "taskEdit"].includes(request.kind) && (
            <div className="field-group">
              <label className="field-label" htmlFor="editor-criteria">Acceptance criteria</label>
              <textarea
                id="editor-criteria"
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
            disabled={!modeAllowed || writing}
            onClick={() => void handleSubmit(false)}
          >
            {writing ? "Publishing..." : isExactUncertainRetry ? "Retry publish" : "Publish"}
          </button>
        </div>
      </div>
    </div>
  );
};
