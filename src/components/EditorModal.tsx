import React, { useEffect, useMemo, useRef, useState } from "react";
import { X } from "lucide-react";
import type { EditorRequest, JSONObject, Mutation, ReadQuery } from "@shared/types";
import { asArray, asBool, asNumber, asObject, asString, isOutcomeUnknown } from "@shared/types";
import { buildPublicationCreatePayload, getEligiblePublicationProjects } from "@shared/commands";
import { api } from "../api/client";
import { useApp } from "../state/AppContext";
import { ErrorNotice } from "./Common";

function newUiOperationId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return `ui_${globalThis.crypto.randomUUID()}`;
  }
  return `ui_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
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
    manualAvailable,
    writing,
    getResource,
    loadResource,
  } = useApp();

  const init = request.initial ?? {};
  const draftKey = request.draftKey ?? `${request.kind}:${request.target ?? "new"}`;
  const eligiblePublicationProjects = useMemo(
    () => getEligiblePublicationProjects(projects),
    [projects],
  );
  const eligiblePublicationProjectIds = useMemo(
    () => new Set(eligiblePublicationProjects.map((p) => asString(p.id) ?? "").filter(Boolean)),
    [eligiblePublicationProjects],
  );
  const initialPubScope =
    request.kind === "publicationCreate"
      ? asString(init.scope) === "project"
        ? "project"
        : "company"
      : asString(init.scope) ?? "company";

  const [title, setTitle] = useState(asString(init.title) ?? asString(init.name) ?? "");
  const [body, setBody] = useState(
    asString(init.description) ?? asString(init.body) ?? asString(init.content) ?? asString(init.text) ?? "",
  );
  const [criteria, setCriteria] = useState(asString(init.acceptance_criteria) ?? "");
  const [projectId, setProjectId] = useState(
    asString(init.project_id) ?? asString(projects[0]?.id) ?? "",
  );
  const [publicationTargetId, setPublicationTargetId] = useState(() => {
    if (request.kind !== "publicationCreate" || initialPubScope !== "project") return "";
    const candidate = (asString(init.target_id) ?? asString(init.project_id) ?? "").trim();
    return eligiblePublicationProjectIds.has(candidate) ? candidate : "";
  });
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
  const [scope, setScope] = useState(initialPubScope);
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
  const pendingOpRef = useRef<{
    operationId: string;
    fingerprint: string;
    uncertain: boolean;
  } | null>(null);

  // Refresh projects when creating a publication so eligibility reflects live server state
  useEffect(() => {
    if (request.kind === "publicationCreate") {
      void loadResource({ kind: "projects" });
    }
  }, [request.kind, loadResource]);

  // Clear project target whenever publication scope leaves project, or if the chosen project becomes ineligible
  useEffect(() => {
    if (request.kind !== "publicationCreate") return;
    if (scope !== "project") {
      if (publicationTargetId !== "") {
        setPublicationTargetId("");
      }
      return;
    }
    if (
      publicationTargetId &&
      projects.length > 0 &&
      !eligiblePublicationProjectIds.has(publicationTargetId)
    ) {
      setPublicationTargetId("");
      setError((prev) =>
        prev ?? "The previously selected project is archived or unavailable. Choose an active project.",
      );
    }
  }, [request.kind, scope, publicationTargetId, projects.length, eligiblePublicationProjectIds]);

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
      if (request.kind === "publicationCreate") {
        const savedKind = asString(d.pubKind);
        if (savedKind && ["diary", "skill", "idea"].includes(savedKind)) {
          setPubKind(savedKind);
        }
        const savedScope = asString(d.scope);
        if (savedScope === "company" || savedScope === "project") {
          setScope(savedScope);
          if (savedScope === "project") {
            setPublicationTargetId((asString(d.targetId) ?? "").trim());
          } else {
            setPublicationTargetId("");
          }
        }
        const savedOp = asObject(d.pendingOp);
        const savedOpId = asString(savedOp?.operationId);
        const savedFp = asString(savedOp?.fingerprint);
        if (savedOpId && savedFp) {
          pendingOpRef.current = { operationId: savedOpId, fingerprint: savedFp, uncertain: true };
        }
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

  const saveDraftNow = async (
    pendingOpOverride?: { operationId: string; fingerprint: string } | null,
  ) => {
    const payload: JSONObject = { title, body, criteria, reason };
    if (request.kind === "publicationCreate") {
      payload.pubKind = pubKind;
      payload.scope = scope;
      payload.targetId = scope === "project" ? publicationTargetId : "";
      const opToSave =
        pendingOpOverride !== undefined
          ? pendingOpOverride
          : pendingOpRef.current?.uncertain
            ? {
                operationId: pendingOpRef.current.operationId,
                fingerprint: pendingOpRef.current.fingerprint,
              }
            : null;
      if (opToSave) {
        payload.pendingOp = opToSave;
      }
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

  const needsReason = ["usageReset", "signInRequest", "taskStop", "taskArchive"].includes(
    request.kind,
  );

  const modeAllowed =
    request.kind === "agentMode" || request.kind === "knowledgeEdit" ? true : manualAvailable;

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
      case "publicationCreate": {
        const bodyPayload: JSONObject = {
          kind: pubKind,
          scope,
          title: title.trim(),
          body,
          attachment_ids: [],
        };
        if (scope === "project" && publicationTargetId.trim()) {
          bodyPayload.target_id = publicationTargetId.trim();
        }
        return {
          mutation: {
            kind: "publicationCreate",
            body: bodyPayload,
          },
          refresh: [
            { kind: "publications" },
            { kind: "publications", publication_kind: pubKind },
          ],
        };
      }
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
    if (submittingRef.current || writing) return;
    setError(null);
    if (request.kind === "noteEdit" && !body.trim() && !bypassEmptyNote) {
      setConfirmClearNote(true);
      return;
    }
    if (needsReason && !reason.trim()) {
      setError("A clear non-secret reason is required.");
      return;
    }
    if (needsAcknowledgement && !acknowledged) {
      setError("Please confirm the acknowledgement checkbox before publishing.");
      return;
    }

    let mutation: Mutation;
    let refresh: ReadQuery[];
    let operationId: string | undefined;
    let fingerprint: string | undefined;

    if (request.kind === "publicationCreate") {
      const built = buildPublicationCreatePayload({
        kind: pubKind,
        scope,
        targetId: scope === "project" ? publicationTargetId : undefined,
        title,
        body,
        attachmentIds: [],
        eligibleProjectIds: eligiblePublicationProjectIds,
      });
      if (!built.ok) {
        setError(built.error);
        return;
      }
      mutation = { kind: "publicationCreate", body: built.body };
      refresh = [
        { kind: "publications" },
        { kind: "publications", publication_kind: pubKind },
      ];
      fingerprint = JSON.stringify(mutation);
      if (
        pendingOpRef.current?.uncertain &&
        pendingOpRef.current.fingerprint === fingerprint
      ) {
        operationId = pendingOpRef.current.operationId;
      } else {
        operationId = newUiOperationId();
      }
    } else {
      const built = buildMutation();
      mutation = built.mutation;
      refresh = built.refresh;
    }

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
        if (request.kind === "publicationCreate") {
          const uncertain = isOutcomeUnknown({
            code: res.code ?? "internal",
            message: res.error ?? "",
            retryable: res.retryable === true,
          });
          if (uncertain && operationId && fingerprint) {
            pendingOpRef.current = { operationId, fingerprint, uncertain: true };
            void saveDraftNow({ operationId, fingerprint }).catch(() => {});
          } else {
            pendingOpRef.current = null;
            void saveDraftNow(null).catch(() => {});
          }
          if (res.code === "prerequisite" || res.code === "not-found") {
            void loadResource({ kind: "projects" });
          }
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

          {["taskCreate", "taskEdit", "projectCreate", "projectEdit", "knowledgeEdit", "publicationCreate", "publicationEdit", "workspaceBind"].includes(request.kind) && (
            <div className="field-group">
              <label className="field-label" htmlFor="editor-title-input">
                {request.kind === "workspaceBind" ? "Local workspace absolute path" : "Title / Name"}
              </label>
              <input
                id="editor-title-input"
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
            <>
              <div className="row" style={{ gap: 12 }}>
                <div className="field-group" style={{ flex: 1 }}>
                  <label className="field-label" htmlFor="publication-kind-select">
                    Kind
                  </label>
                  <select
                    id="publication-kind-select"
                    className="select"
                    value={pubKind}
                    onChange={(e) => {
                      setPubKind(e.target.value);
                      setError(null);
                      markDirty();
                    }}
                  >
                    <option value="diary">Diary</option>
                    <option value="skill">Skill</option>
                    <option value="idea">Idea</option>
                  </select>
                </div>
                <div className="field-group" style={{ flex: 1 }}>
                  <label className="field-label" htmlFor="publication-scope-select">
                    Scope
                  </label>
                  <select
                    id="publication-scope-select"
                    className="select"
                    value={scope}
                    onChange={(e) => {
                      const nextScope = e.target.value;
                      setScope(nextScope);
                      if (nextScope !== "project") {
                        setPublicationTargetId("");
                      }
                      setError(null);
                      markDirty();
                    }}
                  >
                    <option value="company">Company</option>
                    <option value="project">Project</option>
                  </select>
                </div>
              </div>

              {scope === "project" && (
                <div className="field-group">
                  <label className="field-label" htmlFor="publication-project-select">
                    Target project (required)
                  </label>
                  <select
                    id="publication-project-select"
                    className="select"
                    value={publicationTargetId}
                    disabled={eligiblePublicationProjects.length === 0}
                    onChange={(e) => {
                      setPublicationTargetId(e.target.value);
                      setError(null);
                      markDirty();
                    }}
                  >
                    <option value="">
                      {eligiblePublicationProjects.length === 0
                        ? "No eligible active projects available"
                        : "Select a project..."}
                    </option>
                    {eligiblePublicationProjects.map((p) => {
                      const pid = asString(p.id) ?? "";
                      return (
                        <option key={pid} value={pid}>
                          {asString(p.name) || pid}
                        </option>
                      );
                    })}
                  </select>
                  {eligiblePublicationProjects.length === 0 && (
                    <div className="small muted">
                      Project-scoped publications require an active (non-archived) project.
                    </div>
                  )}
                </div>
              )}
            </>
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
              <label className="field-label" htmlFor="editor-body-textarea">
                {request.kind === "agentStatus" ? "Status text" : "Markdown content"}
              </label>
              <textarea
                id="editor-body-textarea"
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
            {writing ? "Publishing..." : "Publish"}
          </button>
        </div>
      </div>
    </div>
  );
};
