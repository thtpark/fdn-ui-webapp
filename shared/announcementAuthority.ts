import type { AgentSnapshot, JSONObject } from "./types.js";
import { asArray, asBool, asString } from "./types.js";

export const PROJECT_ANNOUNCEMENT_DENIED_MESSAGE =
  "Project announcements require current authority for that active project.";

export const GLOBAL_ANNOUNCEMENT_DENIED_MESSAGE =
  "Global announcements require Founder or a current active-project delegate.";

export interface AnnouncementAuthorityState {
  authorized: boolean;
  known: boolean;
  reason?: string;
}

function isActiveActor(actor: AgentSnapshot | undefined): actor is AgentSnapshot {
  if (!actor || !actor.id || !actor.active) return false;
  return asBool(actor.raw?.banned) !== true;
}

export function projectDelegates(project: JSONObject | undefined): string[] {
  if (!project) return [];
  return (asArray(project.delegates) ?? [])
    .map((entry) => asString(entry) ?? "")
    .filter(Boolean);
}

export function isActiveProjectDelegate(
  actor: AgentSnapshot | undefined,
  project: JSONObject | undefined,
): boolean {
  if (!isActiveActor(actor) || !project) return false;
  if (asBool(project.archived) === true) return false;
  return projectDelegates(project).includes(actor.id);
}

/**
 * Mirrors fdn internal/foundation/announcements.go announcementAuthority(scope="project").
 * Requires an active (non-banned) actor, a non-archived project, and either Founder
 * or current delegate status on that exact project.
 */
export function canAnnounceProject(
  actor: AgentSnapshot | undefined,
  project: JSONObject | undefined,
): boolean {
  if (!isActiveActor(actor) || !project) return false;
  if (asBool(project.archived) === true) return false;
  return actor.founder || projectDelegates(project).includes(actor.id);
}

/**
 * Mirrors fdn internal/foundation/announcements.go announcementAuthority(scope="global").
 * Requires an active (non-banned) actor who is either Founder or a delegate on at
 * least one non-archived project.
 */
export function canAnnounceGlobal(
  actor: AgentSnapshot | undefined,
  projects: readonly JSONObject[],
): boolean {
  if (!isActiveActor(actor)) return false;
  if (actor.founder) return true;
  return projects.some((project) => isActiveProjectDelegate(actor, project));
}

export function getAnnouncementAuthority(
  actor: AgentSnapshot | undefined,
  projects: readonly JSONObject[],
  options: {
    scope: "global" | "project";
    project?: JSONObject;
    projectId?: string;
    projectsLoaded?: boolean;
  },
): AnnouncementAuthorityState {
  const deniedReason =
    options.scope === "project"
      ? PROJECT_ANNOUNCEMENT_DENIED_MESSAGE
      : GLOBAL_ANNOUNCEMENT_DENIED_MESSAGE;

  if (!isActiveActor(actor)) {
    return { authorized: false, known: true, reason: deniedReason };
  }

  if (options.scope === "global") {
    if (actor.founder) {
      return { authorized: true, known: true };
    }
    if (canAnnounceGlobal(actor, projects)) {
      return { authorized: true, known: true };
    }
    if (options.projectsLoaded === false) {
      return { authorized: false, known: false };
    }
    return { authorized: false, known: true, reason: deniedReason };
  }

  const targetProject =
    options.project ??
    (options.projectId
      ? projects.find((project) => asString(project.id) === options.projectId)
      : undefined);
  if (!targetProject) {
    if (options.projectsLoaded === false) {
      return { authorized: false, known: false };
    }
    return { authorized: false, known: true, reason: deniedReason };
  }
  if (canAnnounceProject(actor, targetProject)) {
    return { authorized: true, known: true };
  }
  return { authorized: false, known: true, reason: deniedReason };
}
