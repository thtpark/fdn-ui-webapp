import type { JSONObject, JSONValue } from "./types.js";
import { asNumber, asObject, asString } from "./types.js";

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
  const fromList =
    allTasks.find((t) => asString(t.id) === selectedTaskId) ??
    rawTasks.find((t) => asString(t.id) === selectedTaskId);

  if (validDetail && fromList) {
    const detailRev = asNumber(validDetail.revision) ?? 0;
    const listRev = asNumber(fromList.revision) ?? 0;
    return listRev > detailRev ? fromList : validDetail;
  }
  return validDetail ?? fromList;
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
