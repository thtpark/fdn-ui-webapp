import { useState } from "react";
import type { EditorRequest, JSONObject, Mutation, ReadQuery } from "@shared/types";
import { asBool, asObject, asString } from "@shared/types";
import {
  checkedRoutes, completionMode, COMPLETION_MODES, isProjectLead, supportInput, supportRoutes, taskCoordinationAccess,
} from "@shared/taskCoordination";
import { useApp } from "../state/AppContext";
import { SupportRouteFields } from "./SupportRoutes";

export const coordinationEditors = ["taskCompletion", "taskSupport", "taskInherit", "taskDismiss", "projectRoutes"];

export function useCoordinationFields(request: EditorRequest, projectId: string, markDirty: () => void) {
  const { snapshot, agents, projects } = useApp();
  const initial = request.initial ?? {};
  const project = projects.find((p) => p.id === projectId);
  const access = taskCoordinationAccess(initial, snapshot.actor, project);
  const lead = isProjectLead(snapshot.actor, project);
  const creating = request.kind === "taskCreate";
  const editingMode = request.kind === "taskCompletion";
  const original = completionMode(initial.completion_mode);
  const [mode, setMode] = useState(
    editingMode && original?.value === "collaborative" ? "finish-it" : original?.value,
  );
  const [owner, setOwner] = useState(asString(initial.assignee_id) || asString(asObject(initial.coordination)?.owner_id) || "");
  const [capability, setCapability] = useState("");
  const [outcome, setOutcome] = useState("");
  const [criteria, setCriteria] = useState("");
  const [routes, setRoutes] = useState(() => supportRoutes(initial.support_routes));
  const choices = supportRoutes(project?.support_routes) ?? [];
  const roster = agents.filter((a) => a.id && asBool(a.active) !== false && !a.banned);

  function draft(): JSONObject {
    if (creating || editingMode) {
      return { completion_mode: mode ?? "collaborative", owner_id: owner, project_id: projectId };
    }
    if (request.kind === "projectRoutes") return { support_routes: routes ?? [] };
    if (request.kind === "taskSupport") return { capability, outcome, acceptance_criteria: criteria };
    return {};
  }

  function restore(data: JSONObject) {
    if (creating || editingMode) {
      if (data.completion_mode) setMode(completionMode(data.completion_mode)?.value);
      if (typeof data.owner_id === "string") setOwner(data.owner_id);
    }
    if (request.kind === "projectRoutes") setRoutes(supportRoutes(data.support_routes));
    if (request.kind === "taskSupport") {
      setCapability(asString(data.capability) ?? "");
      setOutcome(asString(data.outcome) ?? "");
      setCriteria(asString(data.acceptance_criteria) ?? "");
    }
  }

  function modeFields(): JSONObject {
    if (creating && mode === "collaborative") return {};
    if (!mode || !lead || projectId === "project_adhoc" || (editingMode && !access.changeMode)) {
      throw new Error("Check project authority and task state before changing completion mode.");
    }
    if (mode === original?.value && editingMode) throw new Error("Choose a different completion mode.");
    if (mode !== "finish-it") return { completion_mode: mode };
    if (!owner || !roster.some((a) => a.id === owner)) throw new Error("Choose an active outcome owner.");
    return {
      completion_mode: mode,
      ...(creating ? { coordination: { owner_id: owner } } : { agent_id: owner }),
    };
  }

  function build(reason: string): { mutation: Mutation; refresh: ReadQuery[] } {
    const { target, revision } = request;
    if (!target || !revision || initial.id !== target || initial.revision !== revision) {
      throw new Error("Refresh this record to get its current revision.");
    }
    if (request.kind === "projectRoutes") {
      const current = projects.find((p) => p.id === target);
      if (!routes || current?.revision !== revision || !isProjectLead(snapshot.actor, current) || !supportRoutes(initial.support_routes)) {
        throw new Error("Refresh the project and check its routing policy and permissions.");
      }
      return {
        mutation: { kind: "projectChange", target, revision, body: { support_routes: checkedRoutes(routes), reason } },
        refresh: [{ kind: "project", id: target }, { kind: "projects" }],
      };
    }
    const refresh: ReadQuery[] = [{ kind: "task", id: target }, { kind: "tasks", limit: 200 }, { kind: "taskSummary" }];
    let body: JSONObject;
    if (editingMode) {
      body = { kind: "completion-mode", ...modeFields(), reason: "Updated task completion mode." };
    } else if (request.kind === "taskSupport" && access.request) {
      body = { kind: "request-support", support_request: supportInput(capability, outcome, criteria), reason: "Requested help for this outcome." };
    } else if (request.kind === "taskDismiss" && access.dismiss && initial.support_task_id) {
      body = { kind: "dismiss-support", support_task_id: initial.support_task_id, reason };
      refresh.push({ kind: "task", id: asString(initial.support_task_id) });
    } else if (request.kind === "taskInherit" && access.inherit) {
      body = { kind: "inherit-priority", reason: "Restore priority inheritance from the parent task." };
      refresh.push({ kind: "task", id: asString(asObject(initial.support_for)?.task_id) });
    } else {
      throw new Error("Check task state and your authority for this project.");
    }
    return { mutation: { kind: "taskChange", target, revision, body }, refresh };
  }

  function fields() {
    if (request.kind === "projectRoutes") {
      return routes && <SupportRouteFields routes={routes} onChange={(next) => { setRoutes(next); markDirty(); }} />;
    }
    if (creating || editingMode) {
      if (creating && !lead && mode === "collaborative") return null;
      return (
        <>
          <div className="field-group">
            <label className="field-label" htmlFor="task-mode">Completion mode</label>
            <select className="select" id="task-mode" value={mode ?? ""}
              onChange={(e) => { setMode(completionMode(e.target.value)?.value); markDirty(); }}>
              {!mode && <option value="">Choose a supported mode</option>}
              {COMPLETION_MODES.map((m) => (
                <option key={m.value} value={m.value} disabled={editingMode && original?.value === m.value ||
                  (m.value !== "collaborative" && (!lead || projectId === "project_adhoc"))}>{m.label}</option>
              ))}
            </select>
            <span className="small muted">{completionMode(mode)?.detail}</span>
            {editingMode && <span className="small muted">Changes require a fresh readiness decision. Current priority stays the same.</span>}
          </div>
          {mode === "finish-it" && (
            <div className="field-group">
              <label className="field-label" htmlFor="task-owner">Outcome owner</label>
              <select className="select" id="task-owner" value={owner}
                onChange={(e) => { setOwner(e.target.value); markDirty(); }}>
                <option value="">Choose an agent</option>
                {roster.map((a) => <option key={asString(a.id)} value={asString(a.id)}>{asString(a.name) ?? asString(a.id)}</option>)}
              </select>
            </div>
          )}
        </>
      );
    }
    if (request.kind === "taskSupport") {
      return (
        <>
          <span className="small muted">The owner waits for the accepted result. Project delegates coordinate the request at the parent task’s priority.</span>
          <div className="field-group">
            <label className="field-label" htmlFor="support-capability">Required capability</label>
            <input className="input" id="support-capability" list="project-capabilities" value={capability}
              onChange={(e) => { setCapability(e.target.value); markDirty(); }} />
            <datalist id="project-capabilities">{choices.map((r) => <option key={r.capability} value={r.capability} />)}</datalist>
          </div>
          <div className="field-group">
            <label className="field-label" htmlFor="support-outcome">Requested outcome</label>
            <textarea id="support-outcome" className="textarea" rows={3} value={outcome}
              onChange={(e) => { setOutcome(e.target.value); markDirty(); }} />
          </div>
          <div className="field-group">
            <label className="field-label" htmlFor="support-criteria">Acceptance criteria</label>
            <textarea id="support-criteria" className="textarea" rows={3} value={criteria}
              onChange={(e) => { setCriteria(e.target.value); markDirty(); }} />
          </div>
        </>
      );
    }
    if (request.kind === "taskDismiss") return <p>Dismiss {asString(initial.support_task_id)} and cancel any unfinished support work. This removes the dependency without accepting its result.</p>;
    if (request.kind === "taskInherit") return <p>Clear this override and follow future priority changes on the parent task.</p>;
    return null;
  }

  return { draft, restore, modeFields, fields, build };
}
