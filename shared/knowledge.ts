export const KNOWLEDGE_KINDS = ["memory", "skill", "knowledge"] as const;
export type KnowledgeKind = (typeof KNOWLEDGE_KINDS)[number];

export const KNOWLEDGE_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
export const KNOWLEDGE_CONTENT_MAX_BYTES = 256 * 1024;

export const KNOWLEDGE_CHANGE_FIELDS = [
  "kind",
  "name",
  "content",
  "expected_revision",
  "archived",
  "selected",
] as const;

const ALLOWED_KNOWLEDGE_CHANGE_FIELDS = new Set<string>(KNOWLEDGE_CHANGE_FIELDS);

export type KnowledgeChangePayload = {
  kind: KnowledgeKind;
  name: string;
  content: string;
  expected_revision: number;
  archived: boolean;
  selected: boolean;
};

function invalidKnowledgeError(message: string): Error & { code: string; retryable: boolean } {
  return Object.assign(new Error(message), { code: "invalid", retryable: false });
}

export function isKnowledgeKind(value: unknown): value is KnowledgeKind {
  return typeof value === "string" && (KNOWLEDGE_KINDS as readonly string[]).includes(value);
}

export function parseKnowledgeId(
  id: string | undefined,
): { kind: KnowledgeKind; name: string } | null {
  if (!id) return null;
  const idx = id.indexOf(":");
  if (idx <= 0) return null;
  const kind = id.slice(0, idx);
  const name = id.slice(idx + 1);
  if (!isKnowledgeKind(kind) || !KNOWLEDGE_NAME_PATTERN.test(name)) {
    return null;
  }
  return { kind, name };
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function validateKnowledgeChangeInput(
  raw: Record<string, unknown>,
): KnowledgeChangePayload {
  const unknownKeys = Object.keys(raw).filter((k) => !ALLOWED_KNOWLEDGE_CHANGE_FIELDS.has(k));
  if (unknownKeys.length > 0) {
    throw invalidKnowledgeError(
      `Unsupported private knowledge field(s): ${unknownKeys.sort().join(", ")}.`,
    );
  }

  if (!isKnowledgeKind(raw.kind)) {
    throw invalidKnowledgeError("Private knowledge kind must be memory, skill, or knowledge.");
  }

  if (typeof raw.name !== "string" || !KNOWLEDGE_NAME_PATTERN.test(raw.name)) {
    throw invalidKnowledgeError(
      "Private knowledge name must start with a letter or number and use only letters, numbers, '.', '_', or '-' (max 128 chars).",
    );
  }

  if (
    typeof raw.content !== "string" ||
    raw.content.trim().length === 0 ||
    raw.content.includes("\0") ||
    utf8ByteLength(raw.content) > KNOWLEDGE_CONTENT_MAX_BYTES
  ) {
    throw invalidKnowledgeError(
      "Private knowledge content is required, must not contain NUL bytes, and must be at most 256 KiB.",
    );
  }

  const expectedRevision = raw.expected_revision;
  if (
    typeof expectedRevision !== "number" ||
    !Number.isSafeInteger(expectedRevision) ||
    expectedRevision < 0
  ) {
    throw invalidKnowledgeError(
      "Private knowledge expected_revision must be a non-negative integer (0 on create, current revision on edit).",
    );
  }

  const archived = raw.archived === undefined ? false : raw.archived;
  if (typeof archived !== "boolean") {
    throw invalidKnowledgeError("Private knowledge archived flag must be a boolean.");
  }

  const selected = raw.selected === undefined ? false : raw.selected;
  if (typeof selected !== "boolean") {
    throw invalidKnowledgeError("Private knowledge selected flag must be a boolean.");
  }

  if (archived && selected) {
    throw invalidKnowledgeError("Archived private knowledge cannot be selected.");
  }

  return {
    kind: raw.kind,
    name: raw.name,
    content: raw.content,
    expected_revision: expectedRevision,
    archived,
    selected,
  };
}

export function buildKnowledgePutPayload(params: {
  kind: string;
  name: string;
  content: string;
  expectedRevision: number;
  archived: boolean;
  selected: boolean;
}): KnowledgeChangePayload {
  return validateKnowledgeChangeInput({
    kind: params.kind,
    name: params.name.trim(),
    content: params.content,
    expected_revision: params.expectedRevision,
    archived: params.archived,
    selected: params.selected,
  });
}
