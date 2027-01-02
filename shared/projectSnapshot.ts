import type { JSONObject, JSONValue, ReadQuery, ResourceState } from "./types.js";
import { asNumber, asObject, asString, extractItems } from "./types.js";
import { queryKey } from "./commands.js";

const PROJECTS_LIST_KEY = queryKey({ kind: "projects" });

export interface ProjectSnapshotCandidate {
  project: JSONObject | undefined;
  receivedSeq?: number;
  loadedAt?: number;
}

function finiteVersion(value: JSONValue | undefined): number | undefined {
  const num = asNumber(value);
  return num !== undefined && Number.isFinite(num) ? num : undefined;
}

/**
 * Compares two snapshots of the same Foundation project using authoritative
 * server version fields (`revision`, then `epoch`).
 *
 * Returns > 0 when `a` is newer than `b`, < 0 when `b` is newer than `a`, and
 * 0 when their authoritative version fields are equal (or both absent).
 */
export function compareProjectSnapshots(a: JSONObject, b: JSONObject): number {
  const revA = finiteVersion(a.revision);
  const revB = finiteVersion(b.revision);
  if (revA !== undefined && revB !== undefined && revA !== revB) {
    return revA - revB;
  }

  const epochA = finiteVersion(a.epoch);
  const epochB = finiteVersion(b.epoch);
  if (epochA !== undefined && epochB !== undefined && epochA !== epochB) {
    return epochA - epochB;
  }

  if (revA !== undefined && revB === undefined) return 1;
  if (revA === undefined && revB !== undefined) return -1;
  if (epochA !== undefined && epochB === undefined) return 1;
  if (epochA === undefined && epochB !== undefined) return -1;
  return 0;
}

function isCandidateNewer(
  next: ProjectSnapshotCandidate & { project: JSONObject },
  best: ProjectSnapshotCandidate & { project: JSONObject },
): boolean {
  const cmp = compareProjectSnapshots(next.project, best.project);
  if (cmp !== 0) {
    return cmp > 0;
  }
  if (
    next.receivedSeq !== undefined &&
    best.receivedSeq !== undefined &&
    next.receivedSeq !== best.receivedSeq
  ) {
    return next.receivedSeq > best.receivedSeq;
  }
  if (
    next.loadedAt !== undefined &&
    best.loadedAt !== undefined &&
    next.loadedAt !== best.loadedAt
  ) {
    return next.loadedAt > best.loadedAt;
  }
  return false;
}

/**
 * Selects the newest authoritative project snapshot among candidates for a
 * project. Strictly higher `(revision, epoch)` always wins; monotonic receive
 * order (`receivedSeq`, then `loadedAt`) breaks exact version ties only.
 */
export function selectAuthoritativeProjectSnapshot(
  candidates: readonly ProjectSnapshotCandidate[],
  expectedId?: string,
): JSONObject | undefined {
  let best: (ProjectSnapshotCandidate & { project: JSONObject }) | undefined;
  for (const candidate of candidates) {
    const project = candidate.project;
    if (!project) continue;
    if (expectedId && asString(project.id) !== expectedId) continue;
    const valid = { ...candidate, project };
    if (!best || isCandidateNewer(valid, best)) {
      best = valid;
    }
  }
  return best?.project;
}

/**
 * Resolves the authoritative snapshot for a single project from the cached
 * `{ kind: "projects" }` list resource and `{ kind: "project", id }` single
 * resource. Shared across AppContext, AnnouncementModal, and RegistryWorkspace.
 */
export function resolveProjectSnapshotFromStates(
  projectId: string | undefined,
  projectsState: ResourceState | undefined,
  singleState: ResourceState | undefined,
): JSONObject | undefined {
  if (!projectId) return undefined;
  const fromList = extractItems(projectsState?.value).find(
    (project) => asString(project.id) === projectId,
  );
  const fromSingle = asObject(singleState?.value);
  return selectAuthoritativeProjectSnapshot(
    [
      {
        project: fromList,
        receivedSeq: projectsState?.receivedSeq,
        loadedAt: projectsState?.loadedAt,
      },
      {
        project: fromSingle,
        receivedSeq: singleState?.receivedSeq,
        loadedAt: singleState?.loadedAt,
      },
    ],
    projectId,
  );
}

/**
 * Derives the reconciled projects list from `{ kind: "projects" }` and any
 * cached `{ kind: "project", id }` entries using the same authoritative
 * revision/epoch resolution.
 */
export function deriveReconciledProjects(
  resources: Record<string, ResourceState>,
): JSONObject[] {
  const projectsState = resources[PROJECTS_LIST_KEY];
  const baseProjects = extractItems(projectsState?.value);
  return baseProjects.map((project) => {
    const id = asString(project.id);
    if (!id) return project;
    const singleState = resources[queryKey({ kind: "project", id })];
    return (
      selectAuthoritativeProjectSnapshot(
        [
          {
            project,
            receivedSeq: projectsState?.receivedSeq,
            loadedAt: projectsState?.loadedAt,
          },
          {
            project: asObject(singleState?.value),
            receivedSeq: singleState?.receivedSeq,
            loadedAt: singleState?.loadedAt,
          },
        ],
        id,
      ) ?? project
    );
  });
}

export function parseProjectQueryTarget(
  key: string,
  query?: ReadQuery,
): { kind: "projects" } | { kind: "project"; id: string } | null {
  if (query?.kind === "projects") return { kind: "projects" };
  if (query?.kind === "project" && query.id) return { kind: "project", id: query.id };
  try {
    const parsed = JSON.parse(key) as Record<string, unknown>;
    if (parsed.kind === "projects") return { kind: "projects" };
    if (parsed.kind === "project" && typeof parsed.id === "string" && parsed.id) {
      return { kind: "project", id: parsed.id };
    }
  } catch {
    // Non-JSON resource key
  }
  return null;
}

function replaceProjectListItems(
  original: JSONValue | undefined,
  reconciled: JSONObject[],
): JSONValue {
  if (Array.isArray(original)) {
    return reconciled;
  }
  const obj = asObject(original);
  if (obj && Array.isArray(obj.items)) {
    return { ...obj, items: reconciled };
  }
  return { items: reconciled };
}

/**
 * Reconciles an incoming `{ kind: "projects" }` or `{ kind: "project", id }`
 * resource snapshot into `prev`, preventing stale responses or observations
 * from replacing newer project revisions/epochs.
 */
export function reconcileProjectResourceSnapshot(
  prev: Record<string, ResourceState>,
  key: string,
  query: ReadQuery | undefined,
  incoming: ResourceState,
  options?: { preferCurrentOnEqualVersion?: boolean },
): Record<string, ResourceState> {
  const target = parseProjectQueryTarget(key, query);
  if (!target) {
    return { ...prev, [key]: incoming };
  }

  const preferCurrentOnEqual = options?.preferCurrentOnEqualVersion === true;
  const prevProjectsState = prev[PROJECTS_LIST_KEY];

  if (target.kind === "project") {
    const incomingProject = asObject(incoming.value);
    if (!incomingProject) {
      return { ...prev, [key]: incoming };
    }
    const projectId = asString(incomingProject.id) ?? target.id;
    const prevSingleState = prev[key];
    const currentBest = resolveProjectSnapshotFromStates(
      projectId,
      prevProjectsState,
      prevSingleState,
    );
    if (currentBest) {
      const cmp = compareProjectSnapshots(incomingProject, currentBest);
      if (cmp < 0 || (cmp === 0 && preferCurrentOnEqual)) {
        const preservedLoadedAt =
          prevSingleState?.loadedAt ?? prevProjectsState?.loadedAt ?? incoming.loadedAt;
        const preservedSeq = Math.max(
          prevSingleState?.receivedSeq ?? 0,
          prevProjectsState?.receivedSeq ?? 0,
        );
        return {
          ...prev,
          [key]: {
            loading: false,
            value: currentBest,
            loadedAt: preservedLoadedAt,
            receivedSeq: preservedSeq > 0 ? preservedSeq : incoming.receivedSeq,
            warnings: incoming.warnings,
          },
        };
      }
    }
    const nextResources: Record<string, ResourceState> = { ...prev, [key]: incoming };
    if (prevProjectsState?.value !== undefined) {
      const listItems = extractItems(prevProjectsState.value);
      let updatedList = false;
      const nextListItems = listItems.map((item) => {
        if (asString(item.id) !== projectId) return item;
        if (compareProjectSnapshots(incomingProject, item) > 0) {
          updatedList = true;
          return incomingProject;
        }
        return item;
      });
      if (updatedList) {
        nextResources[PROJECTS_LIST_KEY] = {
          ...prevProjectsState,
          value: replaceProjectListItems(prevProjectsState.value, nextListItems),
        };
      }
    }
    return nextResources;
  }

  // target.kind === "projects"
  const incomingItems = extractItems(incoming.value);
  const nextResources: Record<string, ResourceState> = { ...prev };
  const reconciledItems = incomingItems.map((incomingProject) => {
    const id = asString(incomingProject.id);
    if (!id) return incomingProject;
    const singleKey = queryKey({ kind: "project", id });
    const prevSingleState = prev[singleKey];
    const currentBest = resolveProjectSnapshotFromStates(
      id,
      prevProjectsState,
      prevSingleState,
    );
    let chosen = incomingProject;
    if (currentBest) {
      const cmp = compareProjectSnapshots(incomingProject, currentBest);
      if (cmp < 0 || (cmp === 0 && preferCurrentOnEqual)) {
        chosen = currentBest;
      }
    }
    if (prevSingleState) {
      const prevSingleObj = asObject(prevSingleState.value);
      if (!prevSingleObj || compareProjectSnapshots(chosen, prevSingleObj) > 0) {
        nextResources[singleKey] = {
          ...prevSingleState,
          value: chosen,
          loadedAt: incoming.loadedAt,
          receivedSeq: incoming.receivedSeq,
          failure: undefined,
        };
      }
    }
    return chosen;
  });

  nextResources[key] = {
    ...incoming,
    value: replaceProjectListItems(incoming.value, reconciledItems),
  };
  return nextResources;
}
