import type { AgentSnapshot, JSONObject, JSONValue } from "./types.js";
import { asArray, asBool, asNumber, asObject, asString, extractItems } from "./types.js";
import { projectDelegates } from "./announcementAuthority.js";
import { utf8ByteLength } from "./commands.js";

export const COMPLETION_MODES = [
  { value: "collaborative", label: "Collaborative", detail: "Share work through the project’s normal assignments." },
  { value: "finish-it", label: "Finish it", detail: "One agent owns the outcome and asks for help through project delegates. Required approvals still apply." },
  { value: "review-only", label: "Review only", detail: "Assess the supplied material and return advice with agent tools disabled." },
] as const;

export function completionMode(value: JSONValue | undefined) {
  return COMPLETION_MODES.find((m) => m.value === (value ?? "collaborative"));
}

export function isProjectLead(actor?: AgentSnapshot, project?: JSONObject): boolean {
  return !!(actor?.active && !actor.raw?.banned && project && !project.archived &&
    (actor.founder || projectDelegates(project).includes(actor.id)));
}

export function taskCoordinationAccess(task: JSONObject, actor?: AgentSnapshot, project?: JSONObject) {
  const lead = isProjectLead(actor, project);
  const open = !!(asNumber(task.revision) && task.id && task.project_id === project?.id &&
    !project?.archived && !task.archived && !task.archived_at && !task.active_run && !task.unsafe_retry && !task.waiting &&
    ["draft", "backlogged", "todo", "paused"].includes(asString(task.status) ?? ""));
  const ordinary = open && !task.repetitive && !task.management_key && !task.support_for && task.project_id !== "project_adhoc";
  const owner = !!actor?.active && !actor.raw?.banned &&
    actor.id === asObject(task.coordination)?.owner_id && actor.id === task.assignee_id;
  const policy = asObject(task.policy);
  const approvers = asArray(policy?.required_actors) ?? [];
  const readiness = asObject(task.readiness);
  const approved = readiness?.spec_generation === task.spec_generation && readiness?.project_epoch === project?.epoch;
  return {
    approve: open && lead && !approved && !!actor && !!asNumber(project?.epoch) &&
      !!task.assignee_id && !!asNumber(task.spec_generation) && !!asString(task.description)?.trim() &&
      !!asString(task.acceptance_criteria)?.trim() && !task.management_key && !task.repetitive &&
      !asArray(task.pending_dependencies)?.length && !pendingSupport(task).length &&
      (!approvers.length || approvers.includes(actor.id)) && (!policy?.independent_readiness || task.assignee_id !== actor.id),
    changeMode: ordinary && lead && !!completionMode(task.completion_mode) && !task.recovery_run_id &&
      !task.failures && !pendingSupport(task).length,
    request: ordinary && task.completion_mode === "finish-it" && (lead || owner),
    dismiss: ordinary && lead && task.completion_mode === "finish-it",
    inherit: open && lead && !!task.support_for,
  };
}

export function pendingSupport(task: JSONObject) {
  return extractItems(task.support_requests).filter((s) => s.status !== "done" && !s.dismissed);
}

export function canSupportTask(agent: JSONObject, task: JSONObject, project?: JSONObject) {
  const link = asObject(task.support_for);
  if (!link) return true;
  if (!project || project.id !== task.project_id || agent.active !== true || agent.banned || agent.id === link.owner_id) return false;
  const routes = supportRoutes(project.support_routes);
  if (!routes) return false;
  const match = routes.find((r) => r.capability.toLowerCase() === asString(link.capability)?.toLowerCase());
  return !match || match.agent_ids.includes(asString(agent.id) ?? "");
}

export function taskBadge(task: JSONObject) {
  if (pendingSupport(task).length) return "Waiting for support";
  if (task.support_for) return "Support";
  const mode = completionMode(task.completion_mode);
  return mode?.value !== "collaborative" ? mode?.label : undefined;
}

export function supportInput(capability: string, outcome: string, criteria: string) {
  const field = (value: string, name: string, limit: number) => {
    const clean = value.trim();
    if (!clean || utf8ByteLength(clean) > limit) throw new Error(name + " requires 1–" + limit + " bytes.");
    return clean;
  };
  return {
    capability: field(capability, "Capability", 128),
    outcome: field(outcome, "Requested outcome", 512),
    acceptance_criteria: field(criteria, "Acceptance criteria", 8192),
  };
}

export type SupportRoute = { capability: string; agent_ids: string[]; automatic: boolean };

// A project change replaces the entire list. Never save a partial projection
// if a newer server adds fields this client cannot preserve.
export function supportRoutes(value: JSONValue | undefined): SupportRoute[] | undefined {
  if (value == null) return [];
  const rows = asArray(value);
  if (!rows) return;
  const routes: SupportRoute[] = [];
  for (const row of rows) {
    const item = asObject(row);
    const capability = asString(item?.capability);
    const ids = asArray(item?.agent_ids);
    if (!item || Object.keys(item).some((key) => !["capability", "agent_ids", "automatic"].includes(key)) ||
        capability === undefined || !ids || !ids.every((id): id is string => typeof id === "string") ||
        (item.automatic !== undefined && asBool(item.automatic) === undefined)) return;
    routes.push({ capability, agent_ids: ids, automatic: asBool(item.automatic) ?? false });
  }
  return routes;
}

export function checkedRoutes(routes: SupportRoute[]) {
  if (routes.length > 64) throw new Error("A project may have up to 64 routes.");
  const seen = new Set<string>();
  return routes.map((route) => {
    const capability = route.capability.trim();
    if (!capability || utf8ByteLength(capability) > 128) throw new Error("Enter a capability of 1–128 bytes per route.");
    const key = capability.toLowerCase();
    if (seen.has(key)) throw new Error("Combine duplicate capabilities into one route.");
    seen.add(key);
    if (!route.agent_ids.length || route.agent_ids.length > 32) throw new Error("Choose 1–32 agents for each capability.");
    return { ...route, capability };
  });
}
