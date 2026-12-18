import type { AgentSnapshot, JSONObject } from "./types.js";
import { asArray, asBool, asNumber, asObject, asString } from "./types.js";

export const ADHOC_PROJECT_ID = "project_adhoc";
export const MAX_TASK_CHANGE_REASON_BYTES = 8192;

export interface TaskReadinessState {
  status: "approved" | "stale" | "missing";
  specGeneration: number;
  readinessSpecGeneration?: number;
  actorId?: string;
  projectEpoch?: number;
  currentProjectEpoch?: number;
  at?: number;
  operationId?: string;
  inherited: boolean;
  staleReason?: string;
}

export interface TaskReadinessApprovalCheck {
  authorized: boolean;
  eligibleToDisplay: boolean;
  canApproveNow: boolean;
  alreadyApproved: boolean;
  reason?: string;
  readiness: TaskReadinessState;
}

export function isTaskArchived(task: JSONObject | undefined): boolean {
  if (!task) return false;
  return asBool(task.archived) === true || (asNumber(task.archived_at) ?? 0) > 0;
}

export function isTaskTerminal(status: string | undefined): boolean {
  return status === "done" || status === "wont-do" || status === "cancelled";
}

export function validateTaskApproveReason(
  reason: string,
): { ok: true; value: string } | { ok: false; message: string } {
  const trimmed = reason.trim();
  if (!trimmed) {
    return { ok: false, message: "A clear non-secret reason is required." };
  }
  if (trimmed.includes("\0")) {
    return { ok: false, message: "Reason cannot contain NUL characters." };
  }
  const bytes = new TextEncoder().encode(trimmed).length;
  if (bytes > MAX_TASK_CHANGE_REASON_BYTES) {
    return {
      ok: false,
      message: `Reason must be at most ${MAX_TASK_CHANGE_REASON_BYTES} bytes.`,
    };
  }
  return { ok: true, value: trimmed };
}

export function buildTaskApproveBody(specGeneration: number, reason: string): JSONObject {
  if (!Number.isInteger(specGeneration) || specGeneration < 1) {
    throw new Error("Task specification generation must be a positive integer.");
  }
  const validated = validateTaskApproveReason(reason);
  if (!validated.ok) {
    throw new Error(validated.message);
  }
  return {
    kind: "approve",
    spec_generation: specGeneration,
    reason: validated.value,
  };
}

export function isStaleSpecConflict(errorCode?: string, errorMessage?: string): boolean {
  if (errorCode === "conflict") return true;
  if (!errorMessage) return false;
  return /specification changed|revision changed|spec_generation|expected revision/i.test(
    errorMessage,
  );
}

function actorFromRecord(record: JSONObject): AgentSnapshot | undefined {
  const id = asString(record.id);
  const name = asString(record.name) ?? id ?? "";
  const mode = asString(record.mode) === "manual" ? "manual" : "ai";
  const revision = asNumber(record.revision) ?? 1;
  const founder = asBool(record.founder) ?? false;
  const active = asBool(record.active) === true && asBool(record.banned) !== true;
  if (!id) return undefined;
  return { raw: record, id, name, mode, revision, founder, active };
}

export function isEligibleReadinessApprover(
  actor: AgentSnapshot | undefined,
  project: JSONObject | undefined,
  task: JSONObject,
): { authorized: boolean; reason?: string } {
  if (!actor || !actor.active || asBool(actor.raw.banned) === true) {
    return {
      authorized: false,
      reason: "An active, non-banned account is required to approve task readiness.",
    };
  }
  if (asBool(project?.archived) === true) {
    return {
      authorized: false,
      reason: "Cannot approve task readiness in an archived project.",
    };
  }
  const projectId = asString(task.project_id) ?? "";
  const delegates = (asArray(project?.delegates) ?? [])
    .map((d) => asString(d))
    .filter((d): d is string => Boolean(d));
  const isDelegate = delegates.includes(actor.id);
  const ownAdhoc =
    projectId === ADHOC_PROJECT_ID &&
    asString(task.created_by) === actor.id &&
    asString(task.assignee_id) === actor.id;

  if (!actor.founder && !isDelegate && !ownAdhoc) {
    return {
      authorized: false,
      reason:
        projectId === ADHOC_PROJECT_ID
          ? "Only Founder, a project delegate, or the creator/assignee of this Adhoc task can approve readiness."
          : "Only Founder or a current delegate of this project can approve task readiness.",
    };
  }

  const policy = asObject(task.policy);
  const requiredActors = (asArray(policy?.required_actors) ?? [])
    .map((id) => asString(id))
    .filter((id): id is string => Boolean(id));
  if (requiredActors.length > 0 && !requiredActors.includes(actor.id)) {
    return {
      authorized: false,
      reason: "This task's approval policy restricts readiness approval to named reviewers.",
    };
  }

  const independentReadiness = asBool(policy?.independent_readiness) === true;
  if (independentReadiness && asString(task.assignee_id) === actor.id) {
    return {
      authorized: false,
      reason: "This task requires independent readiness approval from a reviewer other than the assignee.",
    };
  }

  return { authorized: true };
}

export function getTaskReadinessState(
  task: JSONObject,
  project: JSONObject | undefined,
  agents?: JSONObject[],
): TaskReadinessState {
  const specGeneration = asNumber(task.spec_generation) ?? 1;
  const currentProjectEpoch = asNumber(project?.epoch);
  const readiness = asObject(task.readiness);
  const actorId = asString(readiness?.actor_id);

  if (!readiness || !actorId) {
    return {
      status: "missing",
      specGeneration,
      currentProjectEpoch,
      inherited: false,
    };
  }

  const readinessSpecGeneration = asNumber(readiness.spec_generation);
  const projectEpoch = asNumber(readiness.project_epoch);
  const at = asNumber(readiness.at);
  const operationId = asString(readiness.operation_id);
  const inherited = asBool(readiness.inherited) === true;

  if (readinessSpecGeneration !== specGeneration) {
    return {
      status: "stale",
      specGeneration,
      readinessSpecGeneration,
      actorId,
      projectEpoch,
      currentProjectEpoch,
      at,
      operationId,
      inherited,
      staleReason: "Specification changed since readiness was approved.",
    };
  }

  if (
    currentProjectEpoch !== undefined &&
    projectEpoch !== undefined &&
    projectEpoch !== currentProjectEpoch
  ) {
    return {
      status: "stale",
      specGeneration,
      readinessSpecGeneration,
      actorId,
      projectEpoch,
      currentProjectEpoch,
      at,
      operationId,
      inherited,
      staleReason: "Project authority epoch changed since readiness was approved.",
    };
  }

  if (agents && agents.length > 0 && project) {
    const rawActor = agents.find((a) => asString(a.id) === actorId);
    const snapshot = rawActor ? actorFromRecord(rawActor) : undefined;
    if (snapshot && !isEligibleReadinessApprover(snapshot, project, task).authorized) {
      return {
        status: "stale",
        specGeneration,
        readinessSpecGeneration,
        actorId,
        projectEpoch,
        currentProjectEpoch,
        at,
        operationId,
        inherited,
        staleReason: "Previous approver no longer satisfies current readiness policy.",
      };
    }
  }

  return {
    status: "approved",
    specGeneration,
    readinessSpecGeneration,
    actorId,
    projectEpoch,
    currentProjectEpoch,
    at,
    operationId,
    inherited,
  };
}

export function evaluateTaskReadinessApproval(
  actor: AgentSnapshot | undefined,
  project: JSONObject | undefined,
  task: JSONObject,
  agents?: JSONObject[],
): TaskReadinessApprovalCheck {
  const readiness = getTaskReadinessState(task, project, agents);
  const alreadyApproved = readiness.status === "approved" && !readiness.inherited;
  const auth = isEligibleReadinessApprover(actor, project, task);

  if (!auth.authorized) {
    return {
      authorized: false,
      eligibleToDisplay: false,
      canApproveNow: false,
      alreadyApproved,
      reason: auth.reason,
      readiness,
    };
  }

  const status = asString(task.status) ?? "todo";
  if (isTaskArchived(task) || isTaskTerminal(status) || status === "completed" || alreadyApproved) {
    return {
      authorized: true,
      eligibleToDisplay: false,
      canApproveNow: false,
      alreadyApproved,
      reason: alreadyApproved
        ? `Spec v${readiness.specGeneration} already has current readiness approval.`
        : undefined,
      readiness,
    };
  }

  const assigneeId = (asString(task.assignee_id) ?? "").trim();
  const description = (asString(task.description) ?? "").trim();
  const criteria = (asString(task.acceptance_criteria) ?? "").trim();
  const waiting = asObject(task.waiting);
  const activeRun = asObject(task.active_run);

  if (!assigneeId) {
    return {
      authorized: true,
      eligibleToDisplay: true,
      canApproveNow: false,
      alreadyApproved: false,
      reason: "Assign the task before approving readiness.",
      readiness,
    };
  }
  if (!description) {
    return {
      authorized: true,
      eligibleToDisplay: true,
      canApproveNow: false,
      alreadyApproved: false,
      reason: "Add a task description before approving readiness.",
      readiness,
    };
  }
  if (!criteria) {
    return {
      authorized: true,
      eligibleToDisplay: true,
      canApproveNow: false,
      alreadyApproved: false,
      reason: "Add acceptance criteria before approving readiness.",
      readiness,
    };
  }
  if (activeRun) {
    return {
      authorized: true,
      eligibleToDisplay: true,
      canApproveNow: false,
      alreadyApproved: false,
      reason: "Stop the active run before approving readiness.",
      readiness,
    };
  }
  if (waiting) {
    return {
      authorized: true,
      eligibleToDisplay: true,
      canApproveNow: false,
      alreadyApproved: false,
      reason: "Resolve the active task blocker before approving readiness.",
      readiness,
    };
  }

  return {
    authorized: true,
    eligibleToDisplay: true,
    canApproveNow: true,
    alreadyApproved: false,
    readiness,
  };
}
