import type { JSONObject } from "./types.js";
import { asArray, asBool, asNumber, asObject, asString } from "./types.js";

export interface NormalizedPublicationVersion {
  id: string;
  publicationId: string;
  revision: number;
  title: string;
  body: string;
  createdBy: string;
  updatedBy: string;
  createdAt?: number;
  updatedAt?: number;
  archived: boolean;
  allowProjectEdits: boolean;
  sha256: string;
  raw: JSONObject;
}

export function publicationCreatorId(publication: JSONObject | undefined): string {
  return asString(publication?.created_by) ?? "";
}

export function isPublicationCreator(
  actorId: string | undefined,
  publication: JSONObject | undefined,
): boolean {
  const creatorId = publicationCreatorId(publication);
  return Boolean(actorId && creatorId && actorId === creatorId);
}

/**
 * Mirrors fdn's requirePublicationEditor policy:
 * - The publication creator (`created_by`) may always edit or archive it.
 * - Otherwise, only when `scope === "project"` and `allow_project_edits === true`
 *   and the target project exists, is not archived, and lists the actor in `delegates`.
 */
export function canEditPublication(
  actorId: string | undefined,
  publication: JSONObject | undefined,
  projects: JSONObject[],
): boolean {
  if (!actorId || !publication) return false;
  if (isPublicationCreator(actorId, publication)) return true;

  const scope = asString(publication.scope) ?? "";
  const targetId = asString(publication.target_id) ?? "";
  const allowProjectEdits = asBool(publication.allow_project_edits) === true;
  if (scope !== "project" || !allowProjectEdits || !targetId) {
    return false;
  }

  const project = projects.find((p) => asString(p.id) === targetId);
  if (!project || asBool(project.archived) === true) {
    return false;
  }

  const delegates = (asArray(project.delegates) ?? [])
    .map((d) => asString(d))
    .filter((d): d is string => Boolean(d));
  return delegates.includes(actorId);
}

/**
 * Mirrors fdn's ChangePublication rule: only the creator may change
 * `allow_project_edits`, and delegated editing is limited to project scope.
 */
export function canChangePublicationProjectEdits(
  actorId: string | undefined,
  publication: JSONObject | undefined,
): boolean {
  if (!publication) return false;
  return asString(publication.scope) === "project" && isPublicationCreator(actorId, publication);
}

export function normalizePublicationVersion(item: JSONObject): NormalizedPublicationVersion {
  const snap = asObject(item.publication) ?? item;
  const createdBy = asString(snap.created_by) ?? "";
  const updatedBy = asString(snap.updated_by) ?? createdBy;
  const createdAt = asNumber(snap.created_at) ?? asNumber(item.created_at);
  const updatedAt = asNumber(snap.updated_at) ?? createdAt;

  return {
    id: asString(item.id) ?? asString(snap.version_id) ?? "",
    publicationId: asString(item.publication_id) ?? asString(snap.id) ?? "",
    revision: asNumber(snap.revision) ?? asNumber(item.revision) ?? 1,
    title: asString(snap.title) ?? "",
    body: asString(snap.body) ?? "",
    createdBy,
    updatedBy,
    createdAt,
    updatedAt,
    archived: asBool(snap.archived) ?? false,
    allowProjectEdits: asBool(snap.allow_project_edits) ?? false,
    sha256: asString(snap.sha256) ?? "",
    raw: item,
  };
}
