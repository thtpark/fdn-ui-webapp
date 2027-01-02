import { describe, expect, it } from "vitest";
import { classifyMutation } from "../shared/chatCommandPolicy";
import { PREVIEW_IDS as ids, PreviewCLIEngine } from "../shared/previewData";
import {
  canSupportTask, checkedRoutes, completionMode, pendingSupport, supportInput,
  supportRoutes, taskBadge, taskCoordinationAccess,
} from "../shared/taskCoordination";
import type { AgentSnapshot, JSONObject } from "../shared/types";
import { asArray, extractItems } from "../shared/types";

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

  it("synchronizes parent support state, accepted evidence, selective dependencies, eligibility, and replay on preview accept", () => {
    const engine = new PreviewCLIEngine();
    let opSeq = 1;
    const nextOp = (prefix: string) => `${prefix}_${opSeq++}`;
    const read = (id: string) => engine.query({ kind: "task", id }).data as JSONObject;
    const projectObj = engine.query({ kind: "project", id: ids.project }).data as JSONObject;
    const miraSnapshot: AgentSnapshot = {
      id: ids.mira, name: "Mira", raw: {}, mode: "manual", founder: true, active: true, revision: 1,
    };
    const change = (id: string, body: JSONObject, opId = nextOp("chg")) =>
      engine.mutate({ kind: "taskChange", target: id, revision: Number(read(id).revision), body }, opId);

    // Create an unrelated prerequisite in the same project
    const prereq = engine.mutate({
      kind: "taskCreate",
      body: {
        title: "Unrelated prerequisite",
        project_id: ids.project,
        assignee_id: ids.atlas,
        status: "todo",
        description: "Complete prerequisite check",
        acceptance_criteria: "Prerequisite verified",
        policy: { required_actors: [], independent_readiness: true, independent_verification: true },
      },
    }, nextOp("create_prereq")).data as JSONObject;
    const prereqId = String(prereq.id);

    // Create a Finish it parent owned by Ember depending on the unrelated prerequisite
    const parentCreated = engine.mutate({
      kind: "taskCreate",
      body: {
        title: "Deliver field calibration",
        project_id: ids.project,
        completion_mode: "finish-it",
        coordination: { owner_id: ids.ember, depends_on: [prereqId] },
        priority: 4,
        status: "todo",
        description: "Produce the calibrated field report",
        acceptance_criteria: "Both measurements and prerequisite verified",
        policy: { required_actors: [], independent_readiness: true, independent_verification: true },
      },
    }, nextOp("create_parent")).data as JSONObject;
    const parentId = String(parentCreated.id);
    expect(asArray(read(parentId).pending_dependencies)).toEqual([prereqId]);

    // Request two distinct support children on the same parent
    change(parentId, {
      kind: "request-support",
      support_request: {
        capability: "Measurement",
        outcome: "Collect sensor readings",
        acceptance_criteria: "Provide calibrated units",
      },
    });
    change(parentId, {
      kind: "request-support",
      support_request: {
        capability: "Inspection",
        outcome: "Inspect enclosure seal",
        acceptance_criteria: "Confirm seal integrity",
      },
    });
    const requestsInitial = extractItems(read(parentId).support_requests);
    expect(requestsInitial).toHaveLength(2);
    const childA = String(requestsInitial[0].task_id);
    const childB = String(requestsInitial[1].task_id);
    expect(asArray(read(parentId).pending_dependencies)).toEqual([prereqId, childA, childB]);

    // Assign childA to eligible supporter Atlas and deliver a valid completed result
    change(childA, { kind: "assign", agent_id: ids.atlas });
    change(childA, {
      status: "completed",
      result_generation: 1,
      result: {
        spec_generation: 1,
        summary: "Sensor readings calibrated.",
        evidence: ["Drift <= 0.1%", "Signed calibration sheet"],
      },
    });

    // Before independent verification: parent sees completed status, no accepted evidence, and remains blocked
    const parentBeforeAccept = read(parentId);
    expect(extractItems(parentBeforeAccept.support_requests)[0]).toMatchObject({
      task_id: childA,
      status: "completed",
      assignee_id: ids.atlas,
    });
    expect(extractItems(parentBeforeAccept.support_requests)[0].evidence).toBeUndefined();
    expect(asArray(parentBeforeAccept.pending_dependencies)).toEqual([prereqId, childA, childB]);
    expect(pendingSupport(parentBeforeAccept)).toHaveLength(2);
    expect(taskCoordinationAccess(parentBeforeAccept, miraSnapshot, projectObj).approve).toBe(false);
    expect(() =>
      change(parentId, {
        kind: "approve",
        spec_generation: parentBeforeAccept.spec_generation,
        project_epoch: projectObj.epoch,
        reason: "Should fail while support is unaccepted",
      }),
    ).toThrow(/outstanding support/i);

    // Independently accept childA
    const acceptMutation = {
      kind: "taskChange" as const,
      target: childA,
      revision: Number(read(childA).revision),
      body: {
        kind: "verify",
        spec_generation: 1,
        result_generation: 1,
        decision: "accept",
        reason: "Verified calibration evidence independently.",
      },
    };
    const acceptOp = "verify_accept_child_a";
    const acceptedA = engine.mutate(acceptMutation, acceptOp).data as JSONObject;
    expect(acceptedA.status).toBe("done");
    expect(acceptedA.verification).toMatchObject({
      actor_id: ids.mira,
      spec_generation: 1,
      result_generation: 1,
      operation_id: acceptOp,
    });

    // Parent summary reflects done + accepted evidence; only childA dependency removed; childB & prereq stay intact
    const parentAfterA = read(parentId);
    const parentRevAfterA = Number(parentAfterA.revision);
    const summaryAfterA = extractItems(parentAfterA.support_requests);
    expect(summaryAfterA).toHaveLength(2);
    expect(summaryAfterA[0]).toMatchObject({
      task_id: childA,
      status: "done",
      assignee_id: ids.atlas,
      escalation: "",
      evidence: "Sensor readings calibrated.\nDrift <= 0.1%\nSigned calibration sheet",
    });
    expect(summaryAfterA[1]).toMatchObject({
      task_id: childB,
      status: "draft",
    });
    expect(summaryAfterA[1].evidence).toBeUndefined();
    expect(asArray(parentAfterA.pending_dependencies)).toEqual([prereqId, childB]);
    expect(pendingSupport(parentAfterA)).toHaveLength(1);
    expect(parentAfterA).toMatchObject({
      assignee_id: ids.ember,
      priority: 4,
      completion_mode: "finish-it",
      coordination: { owner_id: ids.ember, depends_on: [prereqId] },
    });
    expect(taskCoordinationAccess(parentAfterA, miraSnapshot, projectObj).approve).toBe(false);
    expect(() =>
      change(parentId, {
        kind: "approve",
        spec_generation: parentAfterA.spec_generation,
        project_epoch: projectObj.epoch,
        reason: "Still blocked by childB and prereq",
      }),
    ).toThrow(/outstanding support/i);

    // Exact replay of accept verification does not duplicate requests, evidence, or state transitions
    const replayedAccept = engine.mutate(acceptMutation, acceptOp);
    expect(replayedAccept.warnings).toContain("Replayed exact preview receipt.");
    expect(read(childA).revision).toBe(acceptedA.revision);
    expect(read(parentId).revision).toBe(parentRevAfterA);
    expect(extractItems(read(parentId).support_requests)).toEqual(summaryAfterA);
    expect(asArray(read(parentId).pending_dependencies)).toEqual([prereqId, childB]);

    // Complete and accept childB; unrelated prereq still keeps parent blocked
    change(childB, { kind: "assign", agent_id: ids.atlas });
    change(childB, {
      status: "completed",
      result_generation: 1,
      result: {
        spec_generation: 1,
        summary: "Enclosure seal passed.",
        evidence: ["IP67 pressure hold passed"],
      },
    });
    change(childB, {
      kind: "verify",
      spec_generation: 1,
      result_generation: 1,
      decision: "accept",
      reason: "Confirmed seal report.",
    });
    const parentAfterB = read(parentId);
    expect(pendingSupport(parentAfterB)).toEqual([]);
    expect(extractItems(parentAfterB.support_requests)[1]).toMatchObject({
      task_id: childB,
      status: "done",
      escalation: "",
      evidence: "Enclosure seal passed.\nIP67 pressure hold passed",
    });
    expect(asArray(parentAfterB.pending_dependencies)).toEqual([prereqId]);
    expect(taskCoordinationAccess(parentAfterB, miraSnapshot, projectObj).approve).toBe(false);
    expect(() =>
      change(parentId, {
        kind: "approve",
        spec_generation: parentAfterB.spec_generation,
        project_epoch: projectObj.epoch,
        reason: "Still blocked by unrelated prerequisite",
      }),
    ).toThrow(/outstanding support/i);

    // Satisfy the unrelated prerequisite -> parent now becomes eligible for readiness approval
    change(prereqId, {
      status: "completed",
      result_generation: 1,
      result: {
        spec_generation: 1,
        summary: "Prerequisite completed.",
        evidence: ["Checklist signed"],
      },
    });
    change(prereqId, {
      kind: "verify",
      spec_generation: 1,
      result_generation: 1,
      decision: "accept",
      reason: "Prerequisite accepted.",
    });
    const parentReady = read(parentId);
    expect(asArray(parentReady.pending_dependencies)).toEqual([]);
    expect(pendingSupport(parentReady)).toEqual([]);
    expect(taskCoordinationAccess(parentReady, miraSnapshot, projectObj).approve).toBe(true);
    const approvedParent = change(parentId, {
      kind: "approve",
      spec_generation: parentReady.spec_generation,
      project_epoch: projectObj.epoch,
      reason: "All support requests and prerequisites accepted.",
    }).data as JSONObject;
    expect(approvedParent.readiness).toMatchObject({
      actor_id: ids.mira,
      spec_generation: parentReady.spec_generation,
      project_epoch: projectObj.epoch,
    });
    expect(approvedParent).toMatchObject({
      assignee_id: ids.ember,
      priority: 4,
      completion_mode: "finish-it",
    });
  });

  it("synchronizes parent support state on preview rework, keeps parent blocked, enforces replay and independent gates", () => {
    const engine = new PreviewCLIEngine();
    let opSeq = 1;
    const nextOp = (prefix: string) => `${prefix}_${opSeq++}`;
    const read = (id: string) => engine.query({ kind: "task", id }).data as JSONObject;
    const projectObj = engine.query({ kind: "project", id: ids.project }).data as JSONObject;
    const miraSnapshot: AgentSnapshot = {
      id: ids.mira, name: "Mira", raw: {}, mode: "manual", founder: true, active: true, revision: 1,
    };
    const change = (id: string, body: JSONObject, opId = nextOp("rw")) =>
      engine.mutate({ kind: "taskChange", target: id, revision: Number(read(id).revision), body }, opId);

    // Create a Finish it parent owned by Ember at P1 (rank 4)
    const parentCreated = engine.mutate({
      kind: "taskCreate",
      body: {
        title: "Verify lab readings",
        project_id: ids.project,
        completion_mode: "finish-it",
        coordination: { owner_id: ids.ember },
        priority: 4,
        status: "todo",
        description: "Verify calibrated lab readings before release",
        acceptance_criteria: "All SI readings verified independently",
        policy: { required_actors: [], independent_readiness: true, independent_verification: true },
      },
    }, nextOp("create_parent")).data as JSONObject;
    const parentId = String(parentCreated.id);

    // Request support and override child priority separately
    change(parentId, { kind: "request-support", support_request: request });
    const childId = String(extractItems(read(parentId).support_requests)[0].task_id);
    change(childId, { kind: "edit", priority: 1 });
    change(childId, { kind: "assign", agent_id: ids.atlas });
    change(childId, {
      status: "completed",
      result_generation: 1,
      result: {
        spec_generation: 1,
        summary: "Initial readings collected.",
        evidence: ["Raw table attached without SI units"],
      },
    });
    expect(extractItems(read(parentId).support_requests)[0]).toMatchObject({
      task_id: childId,
      status: "completed",
      priority: 1,
      priority_override: true,
    });
    expect(extractItems(read(parentId).support_requests)[0].evidence).toBeUndefined();

    // Return completed support result for rework
    const reworkMutation = {
      kind: "taskChange" as const,
      target: childId,
      revision: Number(read(childId).revision),
      body: {
        kind: "verify",
        spec_generation: 1,
        result_generation: 1,
        decision: "rework",
        reason: "Add SI units and calibration uncertainty.",
      },
    };
    const reworkOp = "verify_rework_child_1";
    const reworked = engine.mutate(reworkMutation, reworkOp).data as JSONObject;
    expect(reworked).toMatchObject({
      status: "todo",
      spec_generation: 2,
      rework_count: 1,
      priority: 1,
      verification: null,
    });
    expect(reworked.readiness).toMatchObject({
      actor_id: ids.mira,
      spec_generation: 2,
      project_epoch: projectObj.epoch,
    });

    // Parent summary reflects reopened todo state, keeps dependency, stays blocked, and preserves owner/priority
    const parentAfterRework = read(parentId);
    const parentRevAfterRework = Number(parentAfterRework.revision);
    const summaryAfterRework = extractItems(parentAfterRework.support_requests);
    expect(summaryAfterRework).toHaveLength(1);
    expect(summaryAfterRework[0]).toMatchObject({
      task_id: childId,
      status: "todo",
      priority: 1,
      priority_override: true,
      assignee_id: ids.atlas,
    });
    expect(summaryAfterRework[0].evidence).toBeUndefined();
    expect(asArray(parentAfterRework.pending_dependencies)).toEqual([childId]);
    expect(pendingSupport(parentAfterRework)).toHaveLength(1);
    expect(parentAfterRework).toMatchObject({
      assignee_id: ids.ember,
      priority: 4,
      completion_mode: "finish-it",
      coordination: { owner_id: ids.ember },
    });
    expect(taskCoordinationAccess(parentAfterRework, miraSnapshot, projectObj).approve).toBe(false);
    expect(() =>
      change(parentId, {
        kind: "approve",
        spec_generation: parentAfterRework.spec_generation,
        project_epoch: projectObj.epoch,
        reason: "Must remain blocked after rework",
      }),
    ).toThrow(/outstanding support/i);

    const discussionBeforeReplay = extractItems(
      (engine.query({ kind: "discussion", id: childId, limit: 50 }).data as JSONObject).items,
    );
    expect(discussionBeforeReplay).toHaveLength(1);

    // Exact replay of rework does not duplicate comments, requests, dependencies, or bump rework_count/revisions
    const replayedRework = engine.mutate(reworkMutation, reworkOp);
    expect(replayedRework.warnings).toContain("Replayed exact preview receipt.");
    expect(read(childId)).toMatchObject({
      revision: reworked.revision,
      spec_generation: 2,
      rework_count: 1,
    });
    expect(read(parentId).revision).toBe(parentRevAfterRework);
    expect(extractItems(read(parentId).support_requests)).toEqual(summaryAfterRework);
    expect(asArray(read(parentId).pending_dependencies)).toEqual([childId]);
    expect(
      extractItems((engine.query({ kind: "discussion", id: childId, limit: 50 }).data as JSONObject).items),
    ).toHaveLength(1);

    // Independent approval gates remain enforced (self-assigned child cannot be self-verified or self-approved)
    const selfAssigned = engine.mutate({
      kind: "taskCreate",
      body: {
        title: "Self-assigned task",
        project_id: ids.project,
        assignee_id: ids.mira,
        status: "todo",
        description: "Check independent readiness gate",
        acceptance_criteria: "Requires independent approver",
        policy: { required_actors: [], independent_readiness: true, independent_verification: true },
      },
    }, nextOp("self_task")).data as JSONObject;
    const selfId = String(selfAssigned.id);
    expect(() =>
      change(selfId, {
        kind: "approve",
        spec_generation: 1,
        project_epoch: projectObj.epoch,
        reason: "Self approval must fail",
      }),
    ).toThrow(/readiness authority\/policy/i);

    // Second rework triggers delegate review escalation while keeping dependency; subsequent acceptance clears both
    change(childId, {
      status: "completed",
      result_generation: 2,
      result: {
        spec_generation: 2,
        summary: "Second draft still missing uncertainty.",
        evidence: ["SI units added"],
      },
    });
    change(childId, {
      kind: "verify",
      spec_generation: 2,
      result_generation: 2,
      decision: "rework",
      reason: "Still missing calibration uncertainty.",
    });
    expect(extractItems(read(parentId).support_requests)[0]).toMatchObject({
      task_id: childId,
      status: "todo",
      escalation: "Repeated attempts need delegate review.",
    });
    expect(asArray(read(parentId).pending_dependencies)).toEqual([childId]);

    change(childId, {
      status: "completed",
      result_generation: 3,
      result: {
        spec_generation: 3,
        summary: "Complete calibrated SI readings.",
        evidence: ["42.0 ± 0.1 kPa"],
      },
    });
    change(childId, {
      kind: "verify",
      spec_generation: 3,
      result_generation: 3,
      decision: "accept",
      reason: "Verified SI readings and uncertainty.",
    });
    const parentFinal = read(parentId);
    expect(read(childId).status).toBe("done");
    expect(extractItems(parentFinal.support_requests)[0]).toMatchObject({
      task_id: childId,
      status: "done",
      escalation: "",
      evidence: "Complete calibrated SI readings.\n42.0 ± 0.1 kPa",
      priority: 1,
      priority_override: true,
    });
    expect(asArray(parentFinal.pending_dependencies)).toEqual([]);
    expect(pendingSupport(parentFinal)).toEqual([]);
    expect(taskCoordinationAccess(parentFinal, miraSnapshot, projectObj).approve).toBe(true);
  });
});
