import { describe, expect, it } from "vitest";
import { classifyMutation } from "../shared/chatCommandPolicy";
import { PREVIEW_IDS as ids, PreviewCLIEngine } from "../shared/previewData";
import {
  canSupportTask, checkedRoutes, completionMode, pendingSupport, supportInput,
  supportRoutes, taskBadge, taskCoordinationAccess,
} from "../shared/taskCoordination";
import type { AgentSnapshot, JSONObject } from "../shared/types";

const actor: AgentSnapshot = {
  id: "agent_a", name: "Coordinator", raw: {}, mode: "manual", founder: false, active: true, revision: 3,
};
const project = { id: "project_x", epoch: 6, delegates: [actor.id] };
const task = {
  id: "task_x", project_id: project.id, revision: 4, status: "todo", assignee_id: "agent_b",
  description: "Measure the sample", acceptance_criteria: "Provide a report", spec_generation: 2,
};
const request = { capability: "Measurement", outcome: "Collect readings", acceptance_criteria: "Record units" };

describe("completion and capability support", () => {
  it("allows project leaders to choose modes and owners to request scoped help", () => {
    expect(completionMode(undefined)?.value).toBe("collaborative");
    expect(completionMode("future")).toBeUndefined();
    expect(taskCoordinationAccess(task, actor, project).changeMode).toBe(true);
    const assigned = { ...task, completion_mode: "finish-it", coordination: { owner_id: task.assignee_id } };
    const owner = { ...actor, id: task.assignee_id };
    expect(taskCoordinationAccess(assigned, owner, project)).toMatchObject({ request: true, changeMode: false, dismiss: false });
    expect(taskCoordinationAccess(assigned, { ...actor, id: "other" }, project).request).toBe(false);
    const holds: JSONObject[] = [
      { status: "done" }, { waiting: { kind: "retry" } }, { active_run: {} }, { repetitive: true },
      { management_key: "fixed" }, { unsafe_retry: true }, { archived_at: 1 }, { support_for: {} },
    ];
    for (const changed of holds) {
      expect(taskCoordinationAccess({ ...assigned, ...changed }, actor, project)).toMatchObject({ request: false, changeMode: false });
    }
  });

  it("requires independent and named approvers and never treats completed support as accepted", () => {
    const child = { ...task, support_for: { task_id: "task_parent" }, policy: { independent_readiness: true } };
    expect(taskCoordinationAccess(child, actor, project).approve).toBe(true);
    expect(taskCoordinationAccess({ ...child, assignee_id: actor.id }, actor, project).approve).toBe(false);
    expect(taskCoordinationAccess({ ...child, policy: { required_actors: ["other"] } }, actor, project).approve).toBe(false);
    const waiting = { ...task, completion_mode: "finish-it", support_requests: [{ task_id: "x", status: "completed" }] };
    expect(taskBadge(waiting)).toBe("Waiting for support");
    expect(taskCoordinationAccess(waiting, actor, project)).toMatchObject({ approve: false, changeMode: false });
    expect(pendingSupport({ ...waiting, support_requests: [{ task_id: "x", status: "done" }] })).toEqual([]);
  });

  it("preserves unknown routes, rejects invalid input and filters eligible helpers by current project", () => {
    const route = { capability: "Measurement", agent_ids: ["agent_d"], automatic: true };
    const routed = { ...project, support_routes: [route] };
    const child = { ...task, support_for: { capability: "measurement", owner_id: "agent_c" } };
    expect(supportRoutes([{ ...route, new_field: true }])).toBeUndefined();
    expect(checkedRoutes([])).toEqual([]);
    expect(() => checkedRoutes([route, { ...route, capability: "measurement" }])).toThrow(/duplicate/i);
    expect(() => checkedRoutes([{ ...route, agent_ids: [] }])).toThrow();
    expect(() => supportInput("測".repeat(44), "Outcome", "Criteria")).toThrow(/128/);
    expect(() => supportInput("Field work", "", "Criteria")).toThrow(/outcome/i);
    expect(canSupportTask({ id: "agent_c", active: true }, child, project)).toBe(false);
    expect(canSupportTask({ id: "agent_b", active: true }, child, routed)).toBe(false);
    expect(canSupportTask({ id: "agent_d", active: true }, child, routed)).toBe(true);
    expect(canSupportTask({ id: "agent_d", active: false }, child, routed)).toBe(false);
    expect(canSupportTask({ id: "agent_d", active: true }, child, { ...routed, id: "other" })).toBe(false);
  });

  it("requires chat confirmation to dismiss support or overwrite project policy", () => {
    expect(classifyMutation({ kind: "projectChange", body: { support_routes: [] } }).decision).toBe("confirm");
    expect(classifyMutation({ kind: "taskChange", body: { kind: "dismiss-support" } }).decision).toBe("confirm");
  });

  it("replays a preview request once and preserves a separate priority until explicitly reset", () => {
    const engine = new PreviewCLIEngine();
    const target = ids.taskBrief;
    const read = (id: string) => engine.query({ kind: "task", id }).data as JSONObject;
    const change = (id: string, body: JSONObject) => engine.mutate({
      kind: "taskChange", target: id, revision: Number(read(id).revision), body,
    }, "preview_" + id + "_" + read(id).revision);
    change(target, { kind: "completion-mode", completion_mode: "finish-it", agent_id: ids.ember });
    const proposal = { kind: "taskChange" as const, target, revision: Number(read(target).revision),
      body: { kind: "request-support", support_request: request } };
    engine.mutate(proposal, "request");
    engine.mutate(proposal, "request");
    expect(pendingSupport(read(target))).toHaveLength(1);
    const child = String(pendingSupport(read(target))[0].task_id);
    change(target, { kind: "edit", priority: 4 });
    expect(read(child).priority).toBe(4);
    change(child, { kind: "edit", priority: 1 });
    change(target, { kind: "edit", priority: 2 });
    expect(read(child).priority).toBe(1);
    change(child, { kind: "inherit-priority" });
    expect(read(child).priority).toBe(2);
    expect(read(target).assignee_id).toBe(ids.ember);
    change(target, { kind: "dismiss-support", support_task_id: child });
    expect(pendingSupport(read(target))).toEqual([]);
    expect(read(child).status).toBe("cancelled");
  });
});
