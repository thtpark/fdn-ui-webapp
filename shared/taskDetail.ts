import type { JSONObject, JSONValue } from "./types.js";
import { asArray, asNumber, asObject, asString } from "./types.js";

/**
 * Matches fdn's domain.ValidOperation opaque identifier pattern:
 * starts with an alphanumeric character and uses only ASCII letters,
 * digits, '.', '_' or '-' (max 128 chars). Rejects path separators,
 * whitespace, drive prefixes, '~', and '..' traversal segments.
 */
const OPAQUE_WORKSPACE_REF_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

const IMPORTANCE_LABELS: Record<number, string> = {
  1: "Low",
  2: "Normal",
  3: "High",
};

const LEGACY_IMPORTANCE_LABELS: Record<string, string> = {
  low: "Low",
  normal: "Normal",
  medium: "Normal",
  high: "High",
};

export interface FormattedLevel {
  level?: number;
  label: string;
  isEmpty: boolean;
}

export interface SubmittedTaskResult {
  present: boolean;
  summary?: string;
  evidence: string[];
  runId?: string;
  specGeneration?: number;
}

export interface TaskDetailMetadata {
  priority: FormattedLevel;
  importance: FormattedLevel;
  workspaceRef?: string;
}

export interface TaskPublicationPin {
  publicationId?: string;
  versionId: string;
  title?: string;
  kind?: string;
  scope?: string;
  targetId?: string;
  revision?: number;
  sha256?: string;
}

export interface TaskInputFile {
  id: string;
  name?: string;
  mediaType?: string;
  size?: number;
  sha256?: string;
}

export function isOpaqueWorkspaceRef(value: string): boolean {
  return OPAQUE_WORKSPACE_REF_PATTERN.test(value) && !value.includes("..");
}

export function extractOpaqueWorkspaceRef(task: JSONObject | undefined): string | undefined {
  if (!task) return undefined;
  const raw = asString(task.workspace_ref);
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || !isOpaqueWorkspaceRef(trimmed)) return undefined;
  return trimmed;
}

export function formatTaskPriority(value: JSONValue | undefined): FormattedLevel {
  if (typeof value === "number") {
    if (Number.isInteger(value) && value >= 1) {
      return { level: value, label: `P${value}`, isEmpty: false };
    }
    return { label: "Not set", isEmpty: true };
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^[1-9]\d*$/.test(trimmed)) {
      const parsed = Number.parseInt(trimmed, 10);
      if (Number.isSafeInteger(parsed) && parsed >= 1) {
        return { level: parsed, label: `P${parsed}`, isEmpty: false };
      }
    }
  }
  return { label: "Not set", isEmpty: true };
}

export function formatTaskImportance(value: JSONValue | undefined): FormattedLevel {
  if (typeof value === "number") {
    if (Number.isInteger(value) && value >= 1) {
      const name = IMPORTANCE_LABELS[value];
      return {
        level: value,
        label: name ? `${value} (${name})` : String(value),
        isEmpty: false,
      };
    }
    return { label: "Not set", isEmpty: true };
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return { label: "Not set", isEmpty: true };
    if (/^[1-9]\d*$/.test(trimmed)) {
      const parsed = Number.parseInt(trimmed, 10);
      if (Number.isSafeInteger(parsed) && parsed >= 1) {
        const name = IMPORTANCE_LABELS[parsed];
        return {
          level: parsed,
          label: name ? `${parsed} (${name})` : String(parsed),
          isEmpty: false,
        };
      }
    }
    const legacy = LEGACY_IMPORTANCE_LABELS[trimmed.toLowerCase()];
    if (legacy) {
      return { label: legacy, isEmpty: false };
    }
    return { label: trimmed, isEmpty: false };
  }
  return { label: "Not set", isEmpty: true };
}

export function extractSubmittedResult(task: JSONObject | undefined): SubmittedTaskResult {
  const resultObj = asObject(task?.result);
  if (!resultObj) {
    return { present: false, evidence: [] };
  }
  const rawSummary = asString(resultObj.summary);
  const summary = rawSummary && rawSummary.trim().length > 0 ? rawSummary : undefined;

  const evidence: string[] = [];
  const rawEvidence = resultObj.evidence;
  if (Array.isArray(rawEvidence)) {
    for (const entry of rawEvidence) {
      if (typeof entry === "string" && entry.trim().length > 0) {
        evidence.push(entry);
      }
    }
  } else if (typeof rawEvidence === "string" && rawEvidence.trim().length > 0) {
    evidence.push(rawEvidence);
  }

  const rawRunId = asString(resultObj.run_id)?.trim();
  const specGeneration = asNumber(resultObj.spec_generation);

  return {
    present: true,
    summary,
    evidence,
    runId: rawRunId || undefined,
    specGeneration,
  };
}

export function extractTaskDetailMetadata(task: JSONObject | undefined): TaskDetailMetadata {
  return {
    priority: formatTaskPriority(task?.priority),
    importance: formatTaskImportance(task?.importance),
    workspaceRef: extractOpaqueWorkspaceRef(task),
  };
}

export function extractTaskPublicationPins(task: JSONObject | undefined): TaskPublicationPin[] {
  const raw = asArray(task?.publication_pins);
  if (!raw) return [];
  const pins: TaskPublicationPin[] = [];
  const seenVersionIds = new Set<string>();
  for (const entry of raw) {
    const obj = asObject(entry);
    if (!obj) continue;
    const versionId = asString(obj.version_id)?.trim() ?? "";
    if (!versionId || seenVersionIds.has(versionId)) continue;
    seenVersionIds.add(versionId);
    const rawRev = asNumber(obj.revision);
    const revision =
      rawRev !== undefined && Number.isInteger(rawRev) && rawRev >= 1 ? rawRev : undefined;
    pins.push({
      publicationId: asString(obj.publication_id)?.trim() || undefined,
      versionId,
      title: asString(obj.title)?.trim() || undefined,
      kind: asString(obj.kind)?.trim() || undefined,
      scope: asString(obj.scope)?.trim() || undefined,
      targetId: asString(obj.target_id)?.trim() || undefined,
      revision,
      sha256: asString(obj.sha256)?.trim() || undefined,
    });
  }
  return pins;
}

export function extractTaskInputFiles(task: JSONObject | undefined): TaskInputFile[] {
  const raw = asArray(task?.input_files);
  if (!raw) return [];
  const files: TaskInputFile[] = [];
  const seenFileIds = new Set<string>();
  for (const entry of raw) {
    const obj = asObject(entry);
    if (!obj) continue;
    const id = asString(obj.id)?.trim() ?? "";
    if (!id || seenFileIds.has(id)) continue;
    seenFileIds.add(id);
    const rawSize = asNumber(obj.size);
    const size =
      rawSize !== undefined && Number.isFinite(rawSize) && rawSize >= 0 ? rawSize : undefined;
    files.push({
      id,
      name: asString(obj.name)?.trim() || undefined,
      mediaType: asString(obj.media_type)?.trim() || undefined,
      size,
      sha256: asString(obj.sha256)?.trim() || undefined,
    });
  }
  return files;
}

export function formatShortSha256(sha256: string | undefined, length = 14): string | undefined {
  const trimmed = sha256?.trim();
  if (!trimmed) return undefined;
  return trimmed.length > length ? `${trimmed.slice(0, length)}…` : trimmed;
}

export function resolveSelectedTask(
  selectedTaskId: string | undefined,
  detailValue: JSONValue | undefined,
  allTasks: JSONObject[],
  rawTasks: JSONObject[] = [],
): JSONObject | undefined {
  if (!selectedTaskId) return undefined;
  const detailObj = asObject(detailValue);
  const validDetail =
    detailObj && asString(detailObj.id) === selectedTaskId ? detailObj : undefined;
  const fromRaw = rawTasks.find((t) => asString(t.id) === selectedTaskId);
  const fromAll = allTasks.find((t) => asString(t.id) === selectedTaskId);

  let best: JSONObject | undefined = validDetail;
  let bestRev = best ? (asNumber(best.revision) ?? 0) : -1;

  for (const candidate of [fromRaw, fromAll]) {
    if (!candidate) continue;
    const rev = asNumber(candidate.revision) ?? 0;
    if (!best || rev > bestRev) {
      best = candidate;
      bestRev = rev;
    }
  }
  return best;
}

export function sanitizeTaskForTechnicalDetails(task: JSONObject): JSONObject {
  const sanitized: JSONObject = {};
  for (const [key, value] of Object.entries(task)) {
    if (key === "workspace") {
      continue;
    }
    if (key === "workspace_ref") {
      const opaque = extractOpaqueWorkspaceRef(task);
      if (opaque) sanitized[key] = opaque;
      continue;
    }
    sanitized[key] = value;
  }
  return sanitized;
}

export function sanitizeTaskHistoryForDetails(items: JSONObject[]): JSONObject[] {
  return items.map((item) => {
    const snapshot = asObject(item.snapshot);
    if (!snapshot) return item;
    return {
      ...item,
      snapshot: sanitizeTaskForTechnicalDetails(snapshot),
    };
  });
}
