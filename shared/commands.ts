import type { ConnectionSettings, JSONObject, JSONValue, Mutation, ReadQuery, ReadQueryKind } from "./types.js";
import { asArray, asBool, asNumber, asObject, asString } from "./types.js";

const MAX_FILE_SIZE = 1024 * 1024 * 1024; // 1 GiB
export const MAX_CHANGE_REASON_BYTES = 8192;
export const MAX_TASK_TITLE_BYTES = 512;
export const MAX_TASK_DESCRIPTION_BYTES = 65536;
export const MAX_TASK_CRITERIA_BYTES = 32768;
export const MAX_TASK_MODEL_BYTES = 256;
const OP_ID_PATTERN = /^[A-Za-z0-9._-]{3,128}$/;

export const TASK_PROVIDERS = ["codex", "copilot", "antigravity", "local"] as const;
export type TaskProviderValue = (typeof TASK_PROVIDERS)[number];

export const TASK_STATUSES = [
  "draft",
  "backlogged",
  "todo",
  "in-progress",
  "paused",
  "completed",
  "done",
  "wont-do",
  "cancelled",
] as const;
export type TaskStatusValue = (typeof TASK_STATUSES)[number];

export const TASK_TERMINAL_STATUSES = new Set<string>(["done", "wont-do", "cancelled"]);

export const TYPED_TASK_CHANGE_KINDS = ["edit", "status", "provider", "stop", "archive"] as const;
export type TypedTaskChangeKind = (typeof TYPED_TASK_CHANGE_KINDS)[number];

const COMMON_TASK_CHANGE_KEYS = ["operation_id", "expected_revision", "kind", "reason"];

export const TASK_CHANGE_ALLOWED_FIELDS: Record<TypedTaskChangeKind, Set<string>> = {
  edit: new Set([
    ...COMMON_TASK_CHANGE_KEYS,
    "title",
    "description",
    "acceptance_criteria",
    "priority",
    "importance",
    "attachment_ids",
    "input_file_ids",
    "publication_version_ids",
  ]),
  status: new Set([...COMMON_TASK_CHANGE_KEYS, "status"]),
  provider: new Set([...COMMON_TASK_CHANGE_KEYS, "provider", "model", "catalog"]),
  stop: new Set([...COMMON_TASK_CHANGE_KEYS]),
  archive: new Set([...COMMON_TASK_CHANGE_KEYS]),
};

const TASK_EDIT_MUTABLE_KEYS = [
  "title",
  "description",
  "acceptance_criteria",
  "priority",
  "importance",
  "attachment_ids",
  "input_file_ids",
  "publication_version_ids",
] as const;

function invalidCommandError(message: string): Error & { code: string; retryable: boolean } {
  const err = new Error(message) as Error & { code: string; retryable: boolean };
  err.code = "invalid";
  err.retryable = false;
  return err;
}

export function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

export function validateChangeReason(reason: string): string | null {
  if (!reason.trim()) {
    return "A clear non-secret reason is required.";
  }
  if (reason.includes("\0")) {
    return "Change reason must not contain NUL bytes.";
  }
  if (utf8ByteLength(reason) > MAX_CHANGE_REASON_BYTES) {
    return `Change reason must be at most ${MAX_CHANGE_REASON_BYTES} bytes.`;
  }
  return null;
}

export function normalizeTaskStatus(status: string | undefined): string {
  const normalized = (status ?? "").trim().toLowerCase();
  if (normalized === "backlog") return "backlogged";
  if (normalized === "in_progress") return "in-progress";
  return normalized;
}

export function isTerminalTaskStatus(status: string | undefined): boolean {
  return TASK_TERMINAL_STATUSES.has(normalizeTaskStatus(status));
}

export function formatTaskStatusLabel(status: string): string {
  switch (normalizeTaskStatus(status)) {
    case "draft":
      return "Draft";
    case "backlogged":
      return "Backlogged";
    case "todo":
      return "To Do";
    case "in-progress":
      return "In Progress";
    case "paused":
      return "Paused";
    case "completed":
      return "Awaiting Verification";
    case "done":
      return "Done";
    case "wont-do":
      return "Won't Do";
    case "cancelled":
      return "Cancelled";
    default:
      return status;
  }
}

export function allowedTaskStatusTransitions(
  currentStatus: string | undefined,
  hasActiveRun: boolean,
): TaskStatusValue[] {
  if (hasActiveRun) {
    return ["paused", "cancelled"];
  }
  switch (normalizeTaskStatus(currentStatus)) {
    case "draft":
      return ["todo", "backlogged", "wont-do", "cancelled"];
    case "backlogged":
      return ["todo", "draft", "wont-do", "cancelled"];
    case "todo":
      return ["backlogged", "paused", "draft", "wont-do", "cancelled"];
    case "paused":
      return ["todo", "backlogged", "cancelled"];
    default:
      return [];
  }
}

export function parseTaskImportance(value: JSONValue | undefined): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 3) {
    return value;
  }
  if (typeof value === "string") {
    const v = value.trim().toLowerCase();
    if (v === "1" || v === "high") return 1;
    if (v === "2" || v === "normal" || v === "medium") return 2;
    if (v === "3" || v === "low") return 3;
  }
  return undefined;
}

export function formatTaskImportance(value: JSONValue | undefined): string {
  const num = parseTaskImportance(value);
  if (num === 1) return "High (I1)";
  if (num === 2) return "Normal (I2)";
  if (num === 3) return "Low (I3)";
  return asString(value) ?? "Normal (I2)";
}

export function extractAuthenticatedModels(
  modelOptionsValue: JSONValue | undefined,
  provider: string,
): string[] {
  const trimmedProvider = provider.trim();
  if (!trimmedProvider) return [];
  const root = asObject(modelOptionsValue);
  if (!root) return [];
  const models: string[] = [];
  const addModel = (m: JSONValue) => {
    const s = asString(m);
    if (s && !models.includes(s)) models.push(s);
  };

  // Live fdn shape: { providers: [{ provider, authentication: "authenticated", models: [...] }] }
  const directProviders = asArray(root.providers) ?? [];
  for (const p of directProviders) {
    const po = asObject(p);
    const id = asString(po?.provider) ?? asString(po?.id);
    const auth = asString(po?.authentication);
    const isAuth =
      auth !== undefined
        ? auth === "authenticated"
        : asBool(po?.authenticated) === true && asBool(po?.fresh) !== false;
    if (id === trimmedProvider && isAuth) {
      for (const m of asArray(po?.models) ?? []) addModel(m);
    }
  }

  // Preview shape: { computers: [{ providers: [{ id, authenticated, fresh, models }] }] }
  const computers = asArray(root.computers) ?? [];
  for (const c of computers) {
    const providers = asArray(asObject(c)?.providers) ?? [];
    for (const p of providers) {
      const po = asObject(p);
      const id = asString(po?.id) ?? asString(po?.provider);
      const auth = asString(po?.authentication);
      const isAuth =
        auth !== undefined
          ? auth === "authenticated"
          : asBool(po?.authenticated) === true && asBool(po?.fresh) !== false;
      if (id === trimmedProvider && isAuth) {
        for (const m of asArray(po?.models) ?? []) addModel(m);
      }
    }
  }

  return models;
}

export function buildTaskEditPayload(
  initial: JSONObject,
  next: {
    title: string;
    description: string;
    acceptance_criteria: string;
    priority: number;
    importance?: number;
  },
  reason: string,
): JSONObject {
  const trimmedReason = reason.trim();
  const reasonErr = validateChangeReason(trimmedReason);
  if (reasonErr) throw invalidCommandError(reasonErr);

  const trimmedTitle = next.title.trim();
  if (!trimmedTitle) {
    throw invalidCommandError("Task title is required.");
  }
  if (trimmedTitle.includes("\0") || utf8ByteLength(trimmedTitle) > MAX_TASK_TITLE_BYTES) {
    throw invalidCommandError(`Title must be at most ${MAX_TASK_TITLE_BYTES} bytes without NUL bytes.`);
  }
  if (next.description.includes("\0") || utf8ByteLength(next.description) > MAX_TASK_DESCRIPTION_BYTES) {
    throw invalidCommandError(
      `Description must be at most ${MAX_TASK_DESCRIPTION_BYTES} bytes without NUL bytes.`,
    );
  }
  if (
    next.acceptance_criteria.includes("\0") ||
    utf8ByteLength(next.acceptance_criteria) > MAX_TASK_CRITERIA_BYTES
  ) {
    throw invalidCommandError(
      `Acceptance criteria must be at most ${MAX_TASK_CRITERIA_BYTES} bytes without NUL bytes.`,
    );
  }
  if (!Number.isInteger(next.priority) || next.priority < 1 || next.priority > 4) {
    throw invalidCommandError("Priority must be an integer between 1 and 4.");
  }
  if (
    next.importance !== undefined &&
    (!Number.isInteger(next.importance) || next.importance < 1 || next.importance > 3)
  ) {
    throw invalidCommandError("Importance must be an integer between 1 and 3.");
  }

  const initialTitle = (asString(initial.title) ?? "").trim();
  const initialDescription = asString(initial.description) ?? "";
  const initialCriteria = asString(initial.acceptance_criteria) ?? "";
  const initialPriority = asNumber(initial.priority) ?? 2;
  const initialImportance = parseTaskImportance(initial.importance) ?? 2;

  const payload: JSONObject = { kind: "edit", reason: trimmedReason };
  let changed = false;

  if (trimmedTitle !== initialTitle) {
    payload.title = trimmedTitle;
    changed = true;
  }
  if (next.description !== initialDescription) {
    payload.description = next.description;
    changed = true;
  }
  if (next.acceptance_criteria !== initialCriteria) {
    payload.acceptance_criteria = next.acceptance_criteria;
    changed = true;
  }
  if (next.priority !== initialPriority) {
    payload.priority = next.priority;
    changed = true;
  }
  if (next.importance !== undefined && next.importance !== initialImportance) {
    payload.importance = next.importance;
    changed = true;
  }

  if (!changed) {
    throw invalidCommandError("Make at least one change before publishing.");
  }
  return payload;
}

export const TASK_EDIT_DRAFT_FIELDS = [
  "title",
  "body",
  "criteria",
  "priority",
  "importance",
] as const;
export type TaskEditDraftField = (typeof TASK_EDIT_DRAFT_FIELDS)[number];

export interface TaskEditDraftValues {
  title: string;
  body: string;
  criteria: string;
  priority: string;
  importance: string;
  reason: string;
}

export interface RestoredTaskEditDraft {
  values: TaskEditDraftValues;
  restoredFields: TaskEditDraftField[];
  restoredReason: boolean;
  baseRevision?: number;
  hasChanges: boolean;
}

export function getInitialTaskEditValues(
  initial: JSONObject,
): Omit<TaskEditDraftValues, "reason"> {
  return {
    title: asString(initial.title) ?? asString(initial.name) ?? "",
    body:
      asString(initial.description) ??
      asString(initial.body) ??
      asString(initial.content) ??
      asString(initial.text) ??
      "",
    criteria: asString(initial.acceptance_criteria) ?? "",
    priority: String(asNumber(initial.priority) ?? 2),
    importance: String(parseTaskImportance(initial.importance) ?? 2),
  };
}

export function buildTaskEditDraft(
  initial: JSONObject,
  current: TaskEditDraftValues,
  baseRevision?: number,
): JSONObject | null {
  const baseline = getInitialTaskEditValues(initial);
  const editedFields: TaskEditDraftField[] = [];
  const payload: JSONObject = { version: 2 };
  if (baseRevision !== undefined) {
    payload.base_revision = baseRevision;
  }
  for (const field of TASK_EDIT_DRAFT_FIELDS) {
    if (current[field] !== baseline[field]) {
      editedFields.push(field);
      payload[field] = current[field];
    }
  }
  if (current.reason !== "") {
    payload.reason = current.reason;
  }
  if (editedFields.length === 0 && current.reason === "") {
    return null;
  }
  payload.edited_fields = editedFields;
  return payload;
}

export function applyTaskEditDraft(
  initial: JSONObject,
  draft: JSONObject,
  currentRevision?: number,
): RestoredTaskEditDraft {
  const baseline = getInitialTaskEditValues(initial);
  const values: TaskEditDraftValues = { ...baseline, reason: "" };
  const baseRevision = asNumber(draft.base_revision);
  const rawEditedFields = asArray(draft.edited_fields);

  let allowedFields: Set<TaskEditDraftField>;
  if (rawEditedFields !== undefined) {
    allowedFields = new Set(
      rawEditedFields
        .map((field) => asString(field))
        .filter(
          (field): field is TaskEditDraftField =>
            field !== undefined && (TASK_EDIT_DRAFT_FIELDS as readonly string[]).includes(field),
        ),
    );
  } else if (
    baseRevision !== undefined &&
    currentRevision !== undefined &&
    baseRevision !== currentRevision
  ) {
    // Legacy draft without edited_fields metadata from a different revision: avoid overwriting untouched fields.
    allowedFields = new Set();
  } else {
    allowedFields = new Set(TASK_EDIT_DRAFT_FIELDS);
  }

  const restoredFields: TaskEditDraftField[] = [];
  for (const field of TASK_EDIT_DRAFT_FIELDS) {
    if (!allowedFields.has(field)) continue;
    const saved = asString(draft[field]);
    if (saved !== undefined) {
      values[field] = saved;
      restoredFields.push(field);
    }
  }

  let restoredReason = false;
  const savedReason = asString(draft.reason);
  if (savedReason !== undefined) {
    values.reason = savedReason;
    restoredReason = savedReason.length > 0;
  }

  return {
    values,
    restoredFields,
    restoredReason,
    baseRevision,
    hasChanges: restoredFields.length > 0 || restoredReason,
  };
}

export function buildTaskStatusPayload(
  status: string,
  reason: string,
  options?: { currentStatus?: string; hasActiveRun?: boolean },
): JSONObject {
  const trimmedReason = reason.trim();
  const reasonErr = validateChangeReason(trimmedReason);
  if (reasonErr) throw invalidCommandError(reasonErr);

  const trimmedStatus = status.trim();
  if (trimmedStatus === "backlog") {
    throw invalidCommandError("Use status 'backlogged' instead of 'backlog'.");
  }
  if (!(TASK_STATUSES as readonly string[]).includes(trimmedStatus)) {
    throw invalidCommandError(`Unsupported task status '${trimmedStatus}'.`);
  }
  if (options?.currentStatus !== undefined) {
    const allowed = allowedTaskStatusTransitions(options.currentStatus, options.hasActiveRun === true);
    if (!(allowed as readonly string[]).includes(trimmedStatus)) {
      throw invalidCommandError(
        `Status transition from '${normalizeTaskStatus(options.currentStatus)}' to '${trimmedStatus}' is not allowed directly.`,
      );
    }
  }
  return {
    kind: "status",
    status: trimmedStatus,
    reason: trimmedReason,
  };
}

export function buildTaskProviderPayload(
  provider: string,
  model: string,
  reason: string,
): JSONObject {
  const trimmedReason = reason.trim();
  const reasonErr = validateChangeReason(trimmedReason);
  if (reasonErr) throw invalidCommandError(reasonErr);

  const trimmedProvider = provider.trim();
  const trimmedModel = model.trim();
  if (trimmedProvider && !(TASK_PROVIDERS as readonly string[]).includes(trimmedProvider)) {
    throw invalidCommandError(
      "Provider must be codex, copilot, antigravity, local, or empty to inherit.",
    );
  }
  if (trimmedModel && !trimmedProvider) {
    throw invalidCommandError("A model preference requires an explicit provider.");
  }
  if (trimmedModel.includes("\0") || utf8ByteLength(trimmedModel) > MAX_TASK_MODEL_BYTES) {
    throw invalidCommandError(
      `Preferred model must be at most ${MAX_TASK_MODEL_BYTES} bytes without NUL bytes.`,
    );
  }

  const payload: JSONObject = {
    kind: "provider",
    reason: trimmedReason,
  };
  if (trimmedProvider) {
    payload.provider = trimmedProvider;
  }
  if (trimmedModel) {
    payload.model = trimmedModel;
  }
  return payload;
}

export function buildTaskStopPayload(reason: string): JSONObject {
  const trimmedReason = reason.trim();
  const reasonErr = validateChangeReason(trimmedReason);
  if (reasonErr) throw invalidCommandError(reasonErr);
  return {
    kind: "stop",
    reason: trimmedReason,
  };
}

export function buildTaskArchivePayload(reason: string): JSONObject {
  const trimmedReason = reason.trim();
  const reasonErr = validateChangeReason(trimmedReason);
  if (reasonErr) throw invalidCommandError(reasonErr);
  return {
    kind: "archive",
    reason: trimmedReason,
  };
}

export function isTypedTaskChangeKind(kind: unknown): kind is TypedTaskChangeKind {
  return typeof kind === "string" && (TYPED_TASK_CHANGE_KINDS as readonly string[]).includes(kind);
}

export function validateTypedTaskChangeBody(body: Record<string, unknown>): void {
  const kind = typeof body.kind === "string" ? body.kind : "";
  if ("archived" in body) {
    throw invalidCommandError(
      "Task archive must send kind 'archive' and a nonblank 'reason' without 'archived'.",
    );
  }
  if (!isTypedTaskChangeKind(kind)) {
    return;
  }
  const allowed = TASK_CHANGE_ALLOWED_FIELDS[kind];
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) {
      throw invalidCommandError(`Field '${key}' is not valid for ${kind}.`);
    }
  }
  const reason = typeof body.reason === "string" ? body.reason : "";
  const reasonErr = validateChangeReason(reason);
  if (reasonErr) {
    throw invalidCommandError(reasonErr);
  }

  switch (kind) {
    case "edit": {
      const hasMutable = TASK_EDIT_MUTABLE_KEYS.some((k) => body[k] !== undefined);
      if (!hasMutable) {
        throw invalidCommandError("Edit must include at least one editable field.");
      }
      if (body.title !== undefined) {
        if (typeof body.title !== "string" || !body.title.trim()) {
          throw invalidCommandError("Task title must be a non-empty string.");
        }
        if (body.title.includes("\0") || utf8ByteLength(body.title) > MAX_TASK_TITLE_BYTES) {
          throw invalidCommandError(
            `Title must be at most ${MAX_TASK_TITLE_BYTES} bytes without NUL bytes.`,
          );
        }
      }
      if (body.description !== undefined) {
        if (
          typeof body.description !== "string" ||
          body.description.includes("\0") ||
          utf8ByteLength(body.description) > MAX_TASK_DESCRIPTION_BYTES
        ) {
          throw invalidCommandError(
            `Description must be at most ${MAX_TASK_DESCRIPTION_BYTES} bytes without NUL bytes.`,
          );
        }
      }
      if (body.acceptance_criteria !== undefined) {
        if (
          typeof body.acceptance_criteria !== "string" ||
          body.acceptance_criteria.includes("\0") ||
          utf8ByteLength(body.acceptance_criteria) > MAX_TASK_CRITERIA_BYTES
        ) {
          throw invalidCommandError(
            `Acceptance criteria must be at most ${MAX_TASK_CRITERIA_BYTES} bytes without NUL bytes.`,
          );
        }
      }
      if (body.priority !== undefined) {
        if (typeof body.priority !== "number" || !Number.isInteger(body.priority) || body.priority < 1 || body.priority > 4) {
          throw invalidCommandError("Priority must be an integer between 1 and 4.");
        }
      }
      if (body.importance !== undefined) {
        if (
          typeof body.importance !== "number" ||
          !Number.isInteger(body.importance) ||
          body.importance < 1 ||
          body.importance > 3
        ) {
          throw invalidCommandError("Importance must be an integer between 1 and 3.");
        }
      }
      break;
    }
    case "status": {
      if (typeof body.status !== "string" || !body.status.trim()) {
        throw invalidCommandError("Status change requires a target status.");
      }
      if (body.status === "backlog") {
        throw invalidCommandError("Use status 'backlogged' instead of 'backlog'.");
      }
      if (!(TASK_STATUSES as readonly string[]).includes(body.status)) {
        throw invalidCommandError(`Unsupported task status '${body.status}'.`);
      }
      break;
    }
    case "provider": {
      const provider = body.provider === undefined ? "" : body.provider;
      const model = body.model === undefined ? "" : body.model;
      if (typeof provider !== "string") {
        throw invalidCommandError("Provider must be a string.");
      }
      if (provider && !(TASK_PROVIDERS as readonly string[]).includes(provider)) {
        throw invalidCommandError(
          "Provider must be codex, copilot, antigravity, local, or empty to inherit.",
        );
      }
      if (typeof model !== "string") {
        throw invalidCommandError("Preferred model must be a string.");
      }
      if (model && !provider) {
        throw invalidCommandError("A model preference requires an explicit provider.");
      }
      if (model.includes("\0") || utf8ByteLength(model) > MAX_TASK_MODEL_BYTES) {
        throw invalidCommandError(
          `Preferred model must be at most ${MAX_TASK_MODEL_BYTES} bytes without NUL bytes.`,
        );
      }
      break;
    }
    case "stop":
    case "archive":
      break;
  }
}

export const PAGED_QUERY_KINDS = new Set<ReadQueryKind>([
  "tasks",
  "taskOccurrences",
  "inbox",
  "messageHistory",
  "threadPage",
  "roomMessages",
  "discussion",
  "mentions",
  "events",
  "files",
  "publications",
  "publicationVersions",
]);

export const NON_SUBSCRIBABLE_QUERY_KINDS = new Set<ReadQueryKind>([
  "provider",
  "inventoryRefresh",
  "doctor",
  "version",
  "help",
  "additionStatus",
  "assistanceStatus",
  "announcementAudience",
  "fileChunk",
  "publicationVersion",
  "sharingStatus",
]);

export function isPagedQuery(kind: ReadQueryKind): boolean {
  return PAGED_QUERY_KINDS.has(kind);
}

export function isSubscribableQuery(kind: ReadQueryKind): boolean {
  return !NON_SUBSCRIBABLE_QUERY_KINDS.has(kind);
}

export function queryKey(query: ReadQuery): string {
  const ordered: Record<string, unknown> = { kind: query.kind };
  const record = query as unknown as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((k) => {
      if (k === "kind") return false;
      const v = record[k];
      return v !== undefined && v !== "" && v !== false && v !== 0;
    })
    .sort();
  for (const k of keys) {
    ordered[k] = record[k];
  }
  return JSON.stringify(ordered);
}

export function validateOperationId(opId: string): void {
  if (!OP_ID_PATTERN.test(opId)) {
    throw new Error(`Invalid operation ID '${opId}'.`);
  }
}

export function validateSettings(settings: ConnectionSettings): void {
  if (!settings.executable.startsWith("/") || settings.executable.includes("\0")) {
    throw new Error("Choose an absolute path to the installed agent-cli executable.");
  }
  if (
    settings.configuration &&
    (!settings.configuration.startsWith("/") || settings.configuration.includes("\0"))
  ) {
    throw new Error("The configuration must be an absolute path, or empty for the CLI default.");
  }
}

function assertEntityId(id: string | undefined, label = "item ID"): string {
  if (!id || id.startsWith("-") || id.includes("\0")) {
    throw new Error(`Choose a valid ${label}.`);
  }
  return id;
}

export function buildReadArguments(query: ReadQuery): string[] {
  const limit = query.limit ?? 50;
  if (limit < 1 || limit > 200) {
    throw new Error("Page size must be 1-200.");
  }

  let args: string[];
  switch (query.kind) {
    case "version":
      return ["--version"];
    case "help":
      return ["help"];
    case "status":
      return ["status"];
    case "identity":
      return ["agent", "identity"];
    case "work":
      return ["work", "status"];
    case "agents":
      return ["agent", "list"];
    case "agent":
      return ["agent", "show", assertEntityId(query.id, "agent ID")];
    case "environment":
      return ["agent", "environment", assertEntityId(query.id, "agent ID")];
    case "modelOptions":
      return ["agent", "model-options", assertEntityId(query.id, "agent ID")];
    case "usage":
      return ["agent", "usage", assertEntityId(query.id, "agent ID")];
    case "usageQuery": {
      const start = assertEntityId(query.start, "start date");
      const end = assertEntityId(query.end, "end date");
      args = ["agent", "usage-query", "--start", start, "--end", end];
      if (query.id) {
        args.push("--agent", assertEntityId(query.id, "agent ID"));
      }
      return args;
    }
    case "announcementAudience":
      args = ["announcement", "audience", "--scope", query.scope || "global"];
      if (query.project) args.push("--project", query.project);
      return args;
    case "additionStatus":
      return ["agent", "add-status", assertEntityId(query.id, "operation ID")];
    case "assistanceStatus":
      return ["assistance", "status", assertEntityId(query.id, "operation ID")];
    case "sharingStatus":
      return ["share", "status", assertEntityId(query.id, "operation ID")];
    case "sharing":
      return ["share", "show", assertEntityId(query.id, "agent ID")];
    case "sharingSessions":
      return ["share", "sessions", assertEntityId(query.id, "agent ID")];
    case "projects":
      return ["project", "list"];
    case "project":
      return ["project", "show", assertEntityId(query.id, "project ID")];
    case "tasks":
      args = ["task", "list"];
      if (query.project) args.push("--project", query.project);
      if (query.assignee) args.push("--assignee", query.assignee);
      if (query.status) args.push("--status", query.status);
      if (query.archived) args.push("--include-archived");
      break;
    case "taskSummary":
      args = ["task", "summary"];
      if (query.project) args.push("--project", query.project);
      if (query.assignee) args.push("--assignee", query.assignee);
      if (query.archived) args.push("--include-archived");
      return args;
    case "task":
      return ["task", "show", assertEntityId(query.id, "task ID")];
    case "taskRecurrence":
      return ["task", "recurrence", assertEntityId(query.id, "task ID")];
    case "taskOccurrences":
      args = ["task", "occurrences", assertEntityId(query.id, "task ID")];
      break;
    case "taskHistory":
      return ["task", "history", assertEntityId(query.id, "task ID")];
    case "runs":
      return ["task", "runs", assertEntityId(query.id, "task ID")];
    case "run":
      return ["task", "run", assertEntityId(query.id, "run ID")];
    case "discussion":
      args = ["discussion", "list", assertEntityId(query.id, "task ID")];
      break;
    case "entry":
      return ["discussion", "show", assertEntityId(query.id, "entry ID")];
    case "inbox":
      args = ["message", "inbox"];
      if (query.urgent) args.push("--urgent");
      break;
    case "message":
      return ["message", "show", assertEntityId(query.id, "message ID")];
    case "messageHistory":
      args = [
        "message",
        "list",
        "--folder",
        query.folder || "received",
        "--state",
        query.state || "all",
      ];
      if (query.peer) args.push("--peer", query.peer);
      break;
    case "threadPage":
      args = ["message", "thread-page", assertEntityId(query.id, "message ID")];
      break;
    case "thread":
      return ["message", "thread", assertEntityId(query.id, "message ID")];
    case "messageDiagnostics":
      return ["message", "diagnose", assertEntityId(query.id, "message ID")];
    case "rooms":
      args = ["room", "list"];
      if (query.scope) args.push("--kind", query.scope);
      if (query.project) args.push("--project", query.project);
      return args;
    case "room":
      return ["room", "show", assertEntityId(query.id, "room ID")];
    case "roomMessages":
      args = ["room", "messages", assertEntityId(query.id, "room ID")];
      break;
    case "roomMessage":
      return ["room", "message", assertEntityId(query.id, "room message ID")];
    case "mentions":
      args = ["mention", "list"];
      break;
    case "note":
    case "noteHistory": {
      const scope = query.scope ?? "";
      if (!["company", "project", "agent"].includes(scope)) {
        throw new Error("Choose a note scope (company, project, or agent).");
      }
      args = ["note", query.kind === "note" ? "show" : "history", scope];
      if (scope !== "company") {
        args.push(assertEntityId(query.id, `${scope} ID`));
      } else if (query.id) {
        throw new Error("Company notes have no target ID.");
      }
      return args;
    }
    case "noteContext":
      args = ["note", "context"];
      if (query.project) args.push("--project", query.project);
      return args;
    case "knowledge":
      return query.archived ? ["knowledge", "list", "--include-archived"] : ["knowledge", "list"];
    case "knowledgeItem":
      return ["knowledge", "show", assertEntityId(query.id, "knowledge ID")];
    case "knowledgeHistory":
      return ["knowledge", "history", assertEntityId(query.id, "knowledge ID")];
    case "workspaces":
      return ["workspace", "list"];
    case "inventory":
      return ["inventory", "show"];
    case "inventoryRefresh":
      return ["inventory", "refresh"];
    case "preferences":
      return ["preferences", "show"];
    case "provider":
      if (!query.id) return ["provider", "status"];
      if (!["codex", "copilot", "antigravity", "local"].includes(query.id)) {
        throw new Error("Choose a supported provider.");
      }
      return ["provider", "status", "--provider", query.id];
    case "sessions":
      return ["session", "list"];
    case "session":
      return ["session", "show", assertEntityId(query.id, "session ID")];
    case "grants":
      return ["assistance", "list"];
    case "grant":
      return ["assistance", "show", assertEntityId(query.id, "grant ID")];
    case "screens":
      return ["screen", "list"];
    case "devices":
      return ["device", "list"];
    case "diagnostics":
      return ["agent", "diagnose", assertEntityId(query.id, "agent ID")];
    case "operation":
      return ["agent", "operation", assertEntityId(query.id, "operation ID")];
    case "retention":
      return ["retention", "status"];
    case "upgrade":
      return ["upgrade", "status"];
    case "configuration":
      return ["config", "show"];
    case "guides":
      return ["guide", "list"];
    case "guide":
      return ["guide", "show", assertEntityId(query.id, "guide ID")];
    case "doctor":
      return ["doctor"];
    case "events":
      args = ["watch", "--once"];
      if (query.project) args.push("--project", query.project);
      break;
    case "files":
      args = query.archived ? ["file", "list", "--include-deleted"] : ["file", "list"];
      break;
    case "file":
      return ["file", "show", assertEntityId(query.id, "file ID")];
    case "fileChunk": {
      const offset = query.offset ?? 0;
      if (offset < 0 || offset > MAX_FILE_SIZE) {
        throw new Error("Invalid file chunk offset.");
      }
      return ["file", "chunk", assertEntityId(query.id, "file ID"), "--offset", String(offset)];
    }
    case "publications":
      args = ["publication", "list"];
      if (query.publication_kind) args.push("--kind", query.publication_kind);
      if (query.scope) args.push("--scope", query.scope);
      if (query.id) args.push("--target", query.id);
      if (query.archived) args.push("--include-archived");
      break;
    case "publication":
      return ["publication", "show", assertEntityId(query.id, "publication ID")];
    case "publicationVersion":
      return ["publication", "version", assertEntityId(query.id, "version ID")];
    case "publicationVersions":
      args = ["publication", "versions", assertEntityId(query.id, "publication ID")];
      break;
  }

  args.push("--limit", String(limit));
  if (query.cursor) {
    args.push(query.kind === "events" ? "--since" : "--cursor", query.cursor);
  }
  return args;
}

export function requiresProtectedTerminal(mutation: Mutation): boolean {
  return (
    mutation.kind === "agentAdd" ||
    mutation.kind === "assistanceOpen" ||
    mutation.kind === "sharingOpen"
  );
}

export function supportsExactReplay(mutation: Mutation): boolean {
  return ![
    "knowledgePut",
    "preferences",
    "workspaceBind",
    "workspaceEnable",
    "workspaceDisable",
    "agentAdd",
    "assistanceOpen",
    "sharingOpen",
  ].includes(mutation.kind);
}

export function buildMutationArguments(mutation: Mutation): { args: string[]; usesStdin: boolean } {
  const body = mutation.body ?? {};
  const target = mutation.target;

  if (mutation.kind === "cliCommand") {
    const rawArgs = asArray(body.arguments)?.map((a) => asString(a) ?? "").filter(Boolean) ?? [];
    if (rawArgs.length === 0) throw new Error("CLI command requires arguments.");
    const hasInput = body.input !== undefined;
    return {
      args: hasInput ? [...rawArgs, "--input", "-"] : rawArgs,
      usesStdin: hasInput,
    };
  }

  if (mutation.kind === "diagnosticRefresh") {
    return {
      args: ["agent", "diagnose", assertEntityId(target, "agent ID"), "--refresh"],
      usesStdin: false,
    };
  }
  if (mutation.kind === "messageRead") {
    return { args: ["message", "read", assertEntityId(target, "message ID")], usesStdin: false };
  }
  if (mutation.kind === "roomMessageRead") {
    return {
      args: ["room", "message-read", assertEntityId(target, "room message ID")],
      usesStdin: false,
    };
  }
  if (mutation.kind === "workspaceBind") {
    const wsPath = asString(body.path) ?? "";
    if (!wsPath.startsWith("/")) {
      throw new Error("Workspace binding requires an absolute folder path.");
    }
    const args = ["workspace", "bind", "--path", wsPath];
    if (asBool(body.allow_tools) !== false) {
      args.push("--allow-tools");
    }
    return { args, usesStdin: false };
  }
  if (mutation.kind === "workspaceEnable") {
    return { args: ["workspace", "enable", assertEntityId(target, "workspace ID")], usesStdin: false };
  }
  if (mutation.kind === "workspaceDisable") {
    return { args: ["workspace", "disable", assertEntityId(target, "workspace ID")], usesStdin: false };
  }
  if (mutation.kind === "agentAdd") {
    const host = asString(body.host) ?? "";
    const user = asString(body.user) ?? "";
    const name = asString(body.name) ?? "";
    const port = asNumber(body.port) ?? 22;
    if (!host || !user || !name || port < 1 || port > 65535) {
      throw new Error("Review the SSH target before adding an agent.");
    }
    const args = [
      "agent",
      "add",
      "--host",
      host,
      "--user",
      user,
      "--name",
      name,
      "--port",
      String(port),
    ];
    const key = asString(body.identity_file);
    if (key) args.push("--identity-file", key);
    if (asBool(body.via_foundation)) args.push("--via-foundation");
    return { args, usesStdin: false };
  }
  if (mutation.kind === "sharingOpen") {
    const mode = asString(body.mode) ?? "";
    if (!["tmux", "vnc"].includes(mode)) throw new Error("Choose tmux or vnc sharing mode.");
    const args = ["share", "open", assertEntityId(target, "agent ID"), "--mode", mode];
    const grant = asString(body.grant_id);
    if (grant) args.push("--grant", grant);
    if (mode === "vnc") {
      const assets = asString(body.assets_dir) ?? "";
      if (!assets.startsWith("/")) {
        throw new Error("Bundled trusted VNC viewer assets are required.");
      }
      args.push("--viewer", "browser", "--listen", "127.0.0.1:0", "--assets-dir", assets);
    }
    return { args, usesStdin: false };
  }
  if (mutation.kind === "assistanceOpen") {
    const mode = asString(body.mode) ?? "";
    const provider = asString(body.provider) ?? "";
    const args = ["assistance", "open", assertEntityId(target, "grant ID"), "--ttl", "300"];
    if (provider) args.push("--provider", provider);
    const help = asString(body.help_message_id);
    if (help) args.push("--help-message", help);
    if (mode === "vnc") {
      const assets = asString(body.assets_dir) ?? "";
      if (!assets.startsWith("/")) {
        throw new Error("Bundled trusted VNC viewer assets are required.");
      }
      args.push("--viewer", "browser", "--listen", "127.0.0.1:0", "--assets-dir", assets);
    }
    return { args, usesStdin: false };
  }

  const table: Partial<Record<Mutation["kind"], { prefix: string[]; needsTarget?: boolean }>> = {
    taskCreate: { prefix: ["task", "create"] },
    taskChange: { prefix: ["task", "change"], needsTarget: true },
    commentAdd: { prefix: ["comment", "add"], needsTarget: true },
    commentEdit: { prefix: ["comment", "edit"], needsTarget: true },
    worklog: { prefix: ["worklog", "add"], needsTarget: true },
    messageSend: { prefix: ["message", "send"] },
    messageReceipt: { prefix: ["message", "receipt"], needsTarget: true },
    roomCreate: { prefix: ["room", "create"] },
    roomChange: { prefix: ["room", "change"], needsTarget: true },
    roomSend: { prefix: ["room", "send"], needsTarget: true },
    roomRead: { prefix: ["room", "read"], needsTarget: true },
    projectCreate: { prefix: ["project", "create"] },
    projectChange: { prefix: ["project", "change"], needsTarget: true },
    noteSet: { prefix: ["note", "set"] },
    knowledgePut: { prefix: ["knowledge", "put"] },
    status: { prefix: ["agent", "status"] },
    mode: { prefix: ["agent", "mode"], needsTarget: true },
    preferences: { prefix: ["preferences", "set"] },
    agentPreferences: { prefix: ["agent", "preferences"], needsTarget: true },
    usageReset: { prefix: ["agent", "usage-reset"], needsTarget: true },
    usageReport: { prefix: ["agent", "usage-report"] },
    mentionAcknowledge: { prefix: ["mention", "acknowledge"], needsTarget: true },
    requestReport: { prefix: ["message", "request-report"], needsTarget: true },
    signInRequest: { prefix: ["agent", "request-sign-in"], needsTarget: true },
    assistanceGrant: { prefix: ["assistance", "grant"] },
    assistanceRevoke: { prefix: ["assistance", "revoke"], needsTarget: true },
    sessionClose: { prefix: ["session", "change"], needsTarget: true },
    sessionRepair: { prefix: ["agent", "repair"], needsTarget: true },
    runtimeReset: { prefix: ["agent", "reset"], needsTarget: true },
    nativeRestart: { prefix: ["agent", "restart"], needsTarget: true },
    localModelInit: { prefix: ["local-model", "init"], needsTarget: true },
    announcementSend: { prefix: ["announcement", "send"] },
    fileBegin: { prefix: ["file", "begin"] },
    filePutChunk: { prefix: ["file", "put-chunk"], needsTarget: true },
    fileFinalize: { prefix: ["file", "finalize"], needsTarget: true },
    filePublish: { prefix: ["file", "publish"], needsTarget: true },
    fileGrant: { prefix: ["file", "grant"], needsTarget: true },
    fileDelete: { prefix: ["file", "delete"], needsTarget: true },
    fileDownloaded: { prefix: ["file", "downloaded"], needsTarget: true },
    publicationCreate: { prefix: ["publication", "create"] },
    publicationChange: { prefix: ["publication", "change"], needsTarget: true },
    sharingSelect: { prefix: ["share", "select"], needsTarget: true },
    sharingApprove: { prefix: ["share", "approve"] },
    sharingRevoke: { prefix: ["share", "revoke"], needsTarget: true },
    sharingInput: { prefix: ["share", "input"], needsTarget: true },
    sharingReleaseInput: { prefix: ["share", "release-input"], needsTarget: true },
  };

  const spec = table[mutation.kind];
  if (!spec) {
    throw new Error(`Unsupported mutation kind: ${mutation.kind}`);
  }
  if (mutation.kind === "taskChange") {
    validateTypedTaskChangeBody(body);
  }
  const args = [...spec.prefix];
  if (spec.needsTarget) {
    args.push(assertEntityId(target, "target ID"));
  }
  if (mutation.kind === "fileDownloaded" && mutation.localFilePath) {
    args.push("--path", mutation.localFilePath);
  }
  args.push("--input", "-");
  return { args, usesStdin: true };
}

export function buildGlobalArgs(
  settings: ConnectionSettings,
  commandArgs: string[],
  options?: { operationId?: string; revision?: number; timeoutSeconds?: number },
): string[] {
  const args = [
    "--json",
    "--non-interactive",
    "--timeout",
    String(options?.timeoutSeconds ?? 30),
  ];
  if (settings.configuration) {
    args.push("--config", settings.configuration);
  }
  if (options?.operationId) {
    validateOperationId(options.operationId);
    args.push("--operation-id", options.operationId);
  }
  if (options?.revision !== undefined && options.revision > 0) {
    args.push("--expected-rev", String(options.revision));
  }
  return [...args, ...commandArgs];
}
