import type { JSONObject, EditorKind } from "@shared/types";
import { asBool, asNumber, asObject, asString, extractItems } from "@shared/types";
import { completionMode, pendingSupport, taskCoordinationAccess } from "@shared/taskCoordination";
import { formatTaskPriority } from "@shared/taskDetail";
import { projectDelegates } from "@shared/announcementAuthority";
import { useApp } from "../state/AppContext";
import { EntityLinkButton } from "./EntityLink";
import { StateBadge } from "./Common";

export function TaskCoordination({ task }: { task: JSONObject }) {
  const { canWrite, writing, openEditor, projects, snapshot } = useApp();
  const project = projects.find((p) => p.id === task.project_id);
  const access = taskCoordinationAccess(task, snapshot.actor, project);
  const owner = asString(asObject(task.support_for)?.owner_id) ?? asString(asObject(task.coordination)?.owner_id);
  const mode = completionMode(task.completion_mode);
  const parent = asObject(task.support_for);
  const parentId = asString(parent?.task_id);
  const requests = extractItems(task.support_requests);
  const pending = pendingSupport(task);
  const delegates = projectDelegates(project);
  const handoffs = asNumber(task.handoff_count) ?? 0;
  const reworks = asNumber(task.rework_count) ?? 0;
  const suggest = access.changeMode && mode?.value === "collaborative" && (handoffs >= 2 || reworks >= 2);
  const unavailable = !canWrite || writing;
  const edit = (kind: EditorKind, id?: string) => openEditor({
    kind, target: asString(task.id), revision: asNumber(task.revision),
    initial: { ...task, ...(id && { support_task_id: id }), ...(kind === "taskApprove" && project && { project_epoch: project.epoch }) },
    contextTitle: asString(task.title),
    draftKey: [kind, task.id, task.revision, id].filter(Boolean).join(":"),
  });
  if (!access.changeMode && !owner && !task.completion_mode && !requests.length && !parent) return null;
  return (
    <section className="card" aria-label="Task coordination" style={{ display: "grid", gap: 10, overflowWrap: "anywhere" }}>
      <div className="row-between wrap">
        <strong>{parent ? "Support request" : mode?.label ?? "Unknown completion mode"}</strong>
        <div className="row wrap">
          {access.changeMode && (
            <button type="button" className="btn btn-sm" disabled={unavailable} onClick={() => edit("taskCompletion")}>
              {mode?.value === "collaborative" ? "Finish it" : "Change mode"}
            </button>
          )}
          {access.approve && (
            <button type="button" className="btn btn-sm" disabled={unavailable} onClick={() => edit("taskApprove")}>
              Review readiness
            </button>
          )}
          {access.request && (
            <button type="button" className="btn btn-sm" disabled={unavailable} onClick={() => edit("taskSupport")}>
              Request support
            </button>
          )}
        </div>
      </div>
      {parentId && (
        <>
          <div className="row wrap">
            <span className="small">{asString(parent?.capability)} for</span>
            <EntityLinkButton reference={{ kind: "task", id: parentId }} />
          </div>
          <div className="row wrap small muted">
            {asBool(parent?.dismissed) ? "Dismissed" : asBool(parent?.priority_override) ? "Separate priority" : "Inherits parent priority"}
            {access.inherit && asBool(parent?.priority_override) && (
              <button type="button" className="btn btn-sm" disabled={unavailable} onClick={() => edit("taskInherit")}>
                Use parent priority
              </button>
            )}
          </div>
        </>
      )}
      {asString(parent?.escalation) && <span className="small" style={{ color: "var(--orange)" }}>{asString(parent?.escalation)}</span>}
      {owner && <div className="row wrap small">Outcome owner <EntityLinkButton reference={{ kind: "agent", id: owner }} /></div>}
      {(owner || parent || requests.length > 0) && project && (
        <div className="row wrap small">
          Project delegates
          {delegates.length ? delegates.map((id) => (
            <EntityLinkButton key={id} reference={{ kind: "agent", id }} />
          )) : <span className="muted">None assigned</span>}
        </div>
      )}
      {!parent && mode?.value === "review-only" && <span className="small muted">{mode.detail}</span>}
      {suggest && (
        <span className="small muted">
          {handoffs} handoffs · {reworks} rework requests. Consider choosing one owner with Finish it.
        </span>
      )}
      {pending.length > 0 && <strong className="small">Waiting for support · {pending.length}</strong>}
      {requests.map((item) => {
        const id = asString(item.task_id);
        if (!id) return null;
        const agent = asString(item.assignee_id);
        const status = asString(item.status) ?? "Unknown";
        const escalation = asString(item.escalation);
        const evidence = asString(item.evidence);
        const dismissible = access.dismiss && pending.some((s) => s.task_id === id) &&
          !["completed", "in-progress"].includes(status);
        return (
          <div key={id} className="small" style={{ borderTop: "1px solid var(--border)", paddingTop: 8 }}>
            <div className="row wrap">
              <EntityLinkButton reference={{ kind: "task", id }} label={asString(item.capability)} />
              <StateBadge text={status === "completed" ? "Awaiting verification" : status} />
              <span>{formatTaskPriority(item.priority).label}{item.priority_override ? " · Override" : ""}</span>
            </div>
            <div style={{ marginBlock: 4 }}>{asString(item.outcome)}</div>
            {agent ? <EntityLinkButton reference={{ kind: "agent", id: agent }} /> : <span className="muted">Awaiting assignment</span>}
            {escalation && <div style={{ color: "var(--orange)" }}>{escalation}</div>}
            {evidence && <details><summary>Evidence</summary><p style={{ whiteSpace: "pre-wrap" }}>{evidence}</p></details>}
            {dismissible && (
              <button type="button" className="btn btn-sm" disabled={unavailable} onClick={() => edit("taskDismiss", id)}>
                Dismiss request
              </button>
            )}
          </div>
        );
      })}
    </section>
  );
}
