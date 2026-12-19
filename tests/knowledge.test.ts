// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildMutationArguments } from "../shared/commands";
import {
  buildKnowledgePutPayload,
  parseKnowledgeId,
  validateKnowledgeChangeInput,
} from "../shared/knowledge";
import { LocalCLIAdapter } from "../server/cliClient";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Private knowledge contract and strict CLI decoding", () => {
  it("builds strict KnowledgeChange payloads without unsupported id", () => {
    const created = buildKnowledgePutPayload({
      kind: "skill",
      name: "  synth-check_1.0  ",
      content: "Synthetic private skill instructions.",
      expectedRevision: 0,
      archived: false,
      selected: true,
    });

    expect(created).toEqual({
      kind: "skill",
      name: "synth-check_1.0",
      content: "Synthetic private skill instructions.",
      expected_revision: 0,
      archived: false,
      selected: true,
    });
    expect(Object.keys(created).sort()).toEqual([
      "archived",
      "content",
      "expected_revision",
      "kind",
      "name",
      "selected",
    ]);
    expect("id" in created).toBe(false);

    const archivedOnly = buildKnowledgePutPayload({
      kind: "knowledge",
      name: "archived-note",
      content: "Archived content.",
      expectedRevision: 2,
      archived: true,
      selected: false,
    });
    expect(archivedOnly).toEqual({
      kind: "knowledge",
      name: "archived-note",
      content: "Archived content.",
      expected_revision: 2,
      archived: true,
      selected: false,
    });
  });

  it("rejects unsupported fields, invalid kind/name/content, negative revisions, and archived+selected", () => {
    expect(() =>
      validateKnowledgeChangeInput({
        id: "memory:bad",
        kind: "memory",
        name: "bad",
        content: "hello",
        expected_revision: 0,
        archived: false,
        selected: false,
      }),
    ).toThrow(/Unsupported private knowledge field\(s\): id/i);

    expect(() =>
      validateKnowledgeChangeInput({
        kind: "note",
        name: "bad-kind",
        content: "hello",
        expected_revision: 0,
        archived: false,
        selected: false,
      }),
    ).toThrow(/kind must be memory, skill, or knowledge/i);

    expect(() =>
      validateKnowledgeChangeInput({
        kind: "memory",
        name: "-bad name",
        content: "hello",
        expected_revision: 0,
        archived: false,
        selected: false,
      }),
    ).toThrow(/name must start with a letter or number/i);

    expect(() =>
      validateKnowledgeChangeInput({
        kind: "memory",
        name: "empty-body",
        content: "   ",
        expected_revision: 0,
        archived: false,
        selected: false,
      }),
    ).toThrow(/content is required/i);

    expect(() =>
      validateKnowledgeChangeInput({
        kind: "memory",
        name: "neg-rev",
        content: "hello",
        expected_revision: -1,
        archived: false,
        selected: false,
      }),
    ).toThrow(/expected_revision/i);

    expect(() =>
      validateKnowledgeChangeInput({
        kind: "memory",
        name: "conflict-flags",
        content: "hello",
        expected_revision: 0,
        archived: true,
        selected: true,
      }),
    ).toThrow(/Archived private knowledge cannot be selected/i);
  });

  it("parses valid kind:name identifiers and rejects invalid ones", () => {
    expect(parseKnowledgeId("memory:review-checklist")).toEqual({
      kind: "memory",
      name: "review-checklist",
    });
    expect(parseKnowledgeId("skill:deploy.v2_check")).toEqual({
      kind: "skill",
      name: "deploy.v2_check",
    });
    expect(parseKnowledgeId("note:invalid")).toBeNull();
    expect(parseKnowledgeId("memory:bad name")).toBeNull();
    expect(parseKnowledgeId(undefined)).toBeNull();
  });

  it("validates knowledgePut in buildMutationArguments", () => {
    expect(
      buildMutationArguments({
        kind: "knowledgePut",
        body: {
          kind: "memory",
          name: "local-note",
          content: "Body",
          expected_revision: 0,
          archived: false,
          selected: true,
        },
      }),
    ).toEqual({
      args: ["knowledge", "put", "--input", "-"],
      usesStdin: true,
    });

    expect(() =>
      buildMutationArguments({
        kind: "knowledgePut",
        body: {
          id: "memory:local-note",
          kind: "memory",
          name: "local-note",
          content: "Body",
          expected_revision: 0,
          archived: false,
          selected: false,
        },
      }),
    ).toThrow(/Unsupported private knowledge field\(s\): id/i);

    expect(() =>
      buildMutationArguments({
        kind: "knowledgePut",
        revision: 3,
        body: {
          kind: "memory",
          name: "local-note",
          content: "Body",
          expected_revision: 1,
          archived: false,
          selected: false,
        },
      }),
    ).toThrow(/disagrees with expected_revision/i);
  });

  it("sends strict stdin JSON without id or --expected-rev through LocalCLIAdapter", async () => {
    const dir = makeTempDir("fdn-knowledge-cli-");
    const dbPath = path.join(dir, "knowledge.json");
    const logPath = path.join(dir, "invocations.jsonl");
    const mockCli = path.join(dir, "mock-agent-cli.mjs");

    fs.writeFileSync(
      mockCli,
      `#!/usr/bin/env node
import fs from "node:fs";

const args = process.argv.slice(2);
const opIdx = args.indexOf("--operation-id");
const opId = opIdx >= 0 ? args[opIdx + 1] : "op_mock";
const hasExpectedRevFlag = args.includes("--expected-rev");
const cmdIdx = args.indexOf("knowledge");
const sub = cmdIdx >= 0 ? args[cmdIdx + 1] : "";

const dbPath = ${JSON.stringify(dbPath)};
const logPath = ${JSON.stringify(logPath)};
const db = fs.existsSync(dbPath) ? JSON.parse(fs.readFileSync(dbPath, "utf8")) : {};

const emit = (ok, payload, code = 0) => {
  const env = ok
    ? { ok: true, data: payload, operation_id: opId, warnings: [] }
    : { ok: false, operation_id: opId, warnings: [], error: payload };
  process.stdout.write(JSON.stringify(env));
  process.exit(code);
};

if (sub === "put") {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk.toString("utf8");
  const parsed = JSON.parse(raw);
  fs.appendFileSync(logPath, JSON.stringify({ args, hasExpectedRevFlag, body: parsed }) + "\\n");

  const allowed = new Set(["kind", "name", "content", "expected_revision", "archived", "selected"]);
  const unknown = Object.keys(parsed).filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    emit(false, { code: "invalid", message: "invalid JSON or unknown fields", retryable: false }, 2);
  }
  if (parsed.archived && parsed.selected) {
    emit(false, { code: "invalid", message: "archived knowledge cannot be selected", retryable: false }, 2);
  }
  const id = parsed.kind + ":" + parsed.name;
  const existing = db[id];
  const curRev = existing ? existing.revision : 0;
  if (curRev !== parsed.expected_revision) {
    emit(false, { code: "conflict", message: "private knowledge revision changed", retryable: false }, 5);
  }
  const saved = {
    id,
    kind: parsed.kind,
    name: parsed.name,
    content: parsed.content,
    revision: curRev + 1,
    archived: Boolean(parsed.archived),
    selected: Boolean(parsed.selected),
    updated_at: 1797634000,
  };
  db[id] = saved;
  fs.writeFileSync(dbPath, JSON.stringify(db));
  emit(true, saved, 0);
}
if (sub === "list") {
  const includeArchived = args.includes("--include-archived");
  const items = Object.values(db).filter((item) => includeArchived || !item.archived);
  emit(true, items, 0);
}
emit(false, { code: "invalid", message: "unsupported command", retryable: false }, 2);
`,
      { mode: 0o700 },
    );

    const adapter = new LocalCLIAdapter({ executable: mockCli, configuration: "" });
    try {
      const created = await adapter.mutate(
        {
          kind: "knowledgePut",
          body: buildKnowledgePutPayload({
            kind: "memory",
            name: "strict-item",
            content: "Initial synthetic memory",
            expectedRevision: 0,
            archived: false,
            selected: true,
          }),
        },
        "ui_know_create_01",
      );
      expect(created.data).toMatchObject({
        id: "memory:strict-item",
        kind: "memory",
        name: "strict-item",
        content: "Initial synthetic memory",
        revision: 1,
        archived: false,
        selected: true,
      });

      const edited = await adapter.mutate(
        {
          kind: "knowledgePut",
          body: buildKnowledgePutPayload({
            kind: "memory",
            name: "strict-item",
            content: "Updated synthetic memory",
            expectedRevision: 1,
            archived: false,
            selected: true,
          }),
        },
        "ui_know_edit_01",
      );
      expect(edited.data).toMatchObject({
        revision: 2,
        content: "Updated synthetic memory",
        archived: false,
        selected: true,
      });

      await expect(
        adapter.mutate(
          {
            kind: "knowledgePut",
            body: buildKnowledgePutPayload({
              kind: "memory",
              name: "strict-item",
              content: "Stale edit",
              expectedRevision: 1,
              archived: false,
              selected: false,
            }),
          },
          "ui_know_stale_01",
        ),
      ).rejects.toMatchObject({
        code: "conflict",
        message: "private knowledge revision changed",
      });

      const invocations = fs
        .readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(invocations).toHaveLength(3);
      for (const inv of invocations) {
        expect(inv.hasExpectedRevFlag).toBe(false);
        expect(Object.keys(inv.body).sort()).toEqual([
          "archived",
          "content",
          "expected_revision",
          "kind",
          "name",
          "selected",
        ]);
        expect("id" in inv.body).toBe(false);
      }
      expect(invocations.map((i) => i.body.expected_revision)).toEqual([0, 1, 1]);
    } finally {
      await adapter.close();
    }
  });
});
