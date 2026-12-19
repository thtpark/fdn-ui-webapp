// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FoundationLocalServer } from "../server/appServer";
import { PREVIEW_IDS } from "../shared/previewData";

interface ErrorEnvelope {
  ok: boolean;
  error?: {
    code?: string;
    message?: string;
    retryable?: boolean;
  };
}

interface QueryEnvelope<T = Record<string, unknown>> {
  ok: boolean;
  response?: {
    data: T;
    warnings: string[];
  };
  error?: {
    code?: string;
    message?: string;
    retryable?: boolean;
  };
}

const INTERNAL_ERROR_LEAK_PATTERN =
  /cannot read properties|typeerror|syntaxerror|referenceerror|is not a function|at\s+\S+\s*\(/i;

function writeFakeAgentCli(
  dir: string,
  name: string,
  logPath: string,
  options: { failObserve?: boolean } = {},
): string {
  const scriptPath = path.join(dir, name);
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");

const logPath = ${JSON.stringify(logPath)};
const failObserve = ${JSON.stringify(options.failObserve === true)};
const rawArgs = process.argv.slice(2);

function record(entry) {
  fs.appendFileSync(logPath, JSON.stringify(entry) + "\\n", "utf8");
}

// Strip global CLI flags to locate the subcommand
const cmd = [];
for (let i = 0; i < rawArgs.length; i++) {
  const a = rawArgs[i];
  if (a === "--json" || a === "--non-interactive") continue;
  if (a === "--timeout" || a === "--config" || a === "--operation-id" || a === "--expected-rev") {
    i++;
    continue;
  }
  cmd.push(a);
}

record({ type: "spawn", cmd });

function emitEnvelope(data) {
  process.stdout.write(JSON.stringify({ ok: true, data, operation_id: null, warnings: [] }) + "\\n");
}

function getFlag(args, flag) {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

function pageData(kind, limit, cursor) {
  if (kind === "tasks") {
    const all = [
      { id: "task_01", title: "Task 1", status: "todo" },
      { id: "task_02", title: "Task 2", status: "in-progress" },
      { id: "task_03", title: "Task 3", status: "done" },
    ];
    const start = cursor === "page_2" ? 2 : 0;
    const size = Number(limit) || 50;
    const items = all.slice(start, start + size);
    const next_cursor = start + size < all.length ? "page_2" : null;
    return { items, total: all.length, next_cursor };
  }
  if (kind === "discussion") {
    const all = [
      { id: "entry_01", kind: "comment", body: "First" },
      { id: "entry_02", kind: "worklog", body: "Second" },
      { id: "entry_03", kind: "comment", body: "Third" },
    ];
    const start = cursor === "disc_2" ? 2 : 0;
    const size = Number(limit) || 50;
    const items = all.slice(start, start + size);
    const next_cursor = start + size < all.length ? "disc_2" : null;
    return { items, total: all.length, next_cursor };
  }
  if (kind === "events") {
    return {
      items: [{ sequence: 11, topic: "task", cursor_received: cursor || null, limit: Number(limit) || 50 }],
      next_cursor: "seq_11",
    };
  }
  return { items: [] };
}

if (cmd[0] === "--version") {
  emitEnvelope({ version: "0.3.85-test", api_version: 2, schema_version: 2, commit: "test" });
  process.exit(0);
}
if (cmd[0] === "help") {
  emitEnvelope({ commands: ["status", "agent", "task", "discussion", "watch", "observe"] });
  process.exit(0);
}
if (cmd[0] === "agent" && cmd[1] === "identity") {
  emitEnvelope({
    instance_id: "inst_test_01",
    agent_id: "agent_test_01",
    device_id: "device_test_01",
    generation: 1,
  });
  process.exit(0);
}
if (cmd[0] === "status") {
  emitEnvelope({
    agent: {
      id: "agent_test_01",
      name: "TestFounder",
      mode: "manual",
      revision: 1,
      founder: true,
      active: true,
    },
  });
  process.exit(0);
}
if (cmd[0] === "task" && cmd[1] === "list") {
  emitEnvelope(pageData("tasks", getFlag(cmd, "--limit"), getFlag(cmd, "--cursor")));
  process.exit(0);
}
if (cmd[0] === "discussion" && cmd[1] === "list") {
  emitEnvelope(pageData("discussion", getFlag(cmd, "--limit"), getFlag(cmd, "--cursor")));
  process.exit(0);
}
if (cmd[0] === "watch" && cmd[1] === "--once") {
  emitEnvelope(pageData("events", getFlag(cmd, "--limit"), getFlag(cmd, "--since")));
  process.exit(0);
}
if (cmd[0] === "observe") {
  if (failObserve) {
    process.stderr.write("observer unavailable\\n");
    process.exit(1);
  }
  process.stdout.write(
    JSON.stringify({
      protocol: 1,
      type: "ready",
      data: { api_version: 2, schema_version: 2 },
    }) + "\\n",
  );
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const req = JSON.parse(trimmed);
    record({ type: "observe", op: req.op, query: req.query ?? null, queries: req.queries ?? null });
    if (req.op === "subscribe") {
      process.stdout.write(JSON.stringify({ protocol: 1, type: "result", id: req.id, data: { ok: true } }) + "\\n");
      return;
    }
    if (req.op === "get") {
      const q = req.query || {};
      let data;
      if (q.kind === "status") {
        data = {
          agent: {
            id: "agent_test_01",
            name: "TestFounder",
            mode: "manual",
            revision: 1,
            founder: true,
            active: true,
          },
        };
      } else if (q.kind === "identity") {
        data = {
          instance_id: "inst_test_01",
          agent_id: "agent_test_01",
          device_id: "device_test_01",
          generation: 1,
        };
      } else if (q.kind === "tasks" || q.kind === "discussion" || q.kind === "events") {
        data = pageData(q.kind, q.limit, q.cursor);
      } else {
        data = { items: [] };
      }
      process.stdout.write(JSON.stringify({ protocol: 1, type: "result", id: req.id, data }) + "\\n");
    }
  });
  return;
}

process.stdout.write(
  JSON.stringify({
    ok: false,
    error: { code: "invalid", message: "unexpected fake cli command: " + cmd.join(" "), retryable: false },
  }) + "\\n",
);
process.exit(1);
`;
  fs.writeFileSync(scriptPath, script, { mode: 0o755 });
  return scriptPath;
}

function readLogEntries(logPath: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(logPath)) return [];
  const text = fs.readFileSync(logPath, "utf8").trim();
  if (!text) return [];
  return text.split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function postRaw(
  baseUrl: string,
  route: string,
  rawBody: string,
): Promise<{ status: number; data: ErrorEnvelope }> {
  const res = await fetch(`${baseUrl}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: rawBody,
  });
  return { status: res.status, data: (await res.json()) as ErrorEnvelope };
}

async function postJson<T>(
  baseUrl: string,
  route: string,
  body: unknown,
): Promise<{ status: number; data: T }> {
  const res = await fetch(`${baseUrl}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: (await res.json()) as T };
}

function assertCleanHttp400(
  response: { status: number; data: ErrorEnvelope },
  expectedMessage?: RegExp,
): void {
  expect(response.status).toBe(400);
  expect(response.data.ok).toBe(false);
  expect(response.data.error?.code).toBe("invalid");
  expect(response.data.error?.retryable).toBe(false);
  const message = response.data.error?.message ?? "";
  expect(message.length).toBeGreaterThan(0);
  expect(message).not.toMatch(INTERNAL_ERROR_LEAK_PATTERN);
  if (expectedMessage) {
    expect(message).toMatch(expectedMessage);
  }
}

describe("Web read query contract validation before CLI dispatch", () => {
  let tmpRoot = "";

  beforeAll(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "fdn-web-query-contract-"));
  });

  afterAll(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("rejects missing, unknown, repositories, products, and malformed queries with HTTP 400 and zero CLI invocations while preserving paginated reads", async () => {
    const storeRoot = path.join(tmpRoot, "store-observer");
    const logPath = path.join(tmpRoot, "observer-cli.ndjson");
    const fakeCli = writeFakeAgentCli(tmpRoot, "fake-agent-cli-observer", logPath);

    const server = new FoundationLocalServer({ port: 0, initialPreview: false, storeRoot });
    const { url: baseUrl } = await server.start();

    try {
      const connectRes = await postJson<{ ok: boolean }>(baseUrl, "/api/connect", {
        preview: false,
        settings: { executable: fakeCli, configuration: "" },
      });
      expect(connectRes.status).toBe(200);
      expect(connectRes.data.ok).toBe(true);

      const baselineCalls = readLogEntries(logPath).length;
      expect(baselineCalls).toBeGreaterThan(0);

      const invalidPayloads: Array<{ label: string; raw?: string; body?: unknown; pattern: RegExp }> = [
        { label: "empty body", raw: "", pattern: /requires a 'kind'/i },
        { label: "malformed json", raw: "{not valid json", pattern: /valid JSON/i },
        { label: "missing kind", body: {}, pattern: /requires a 'kind'/i },
        { label: "null kind", body: { kind: null }, pattern: /requires a 'kind'/i },
        { label: "empty kind", body: { kind: "" }, pattern: /non-empty string/i },
        { label: "whitespace kind", body: { kind: "   " }, pattern: /non-empty string/i },
        { label: "numeric kind", body: { kind: 42 }, pattern: /non-empty string/i },
        { label: "null body", body: null, pattern: /JSON object/i },
        { label: "array body", body: [], pattern: /JSON object/i },
        { label: "string body", body: "tasks", pattern: /JSON object/i },
        { label: "unknown kind", body: { kind: "unknownQuery" }, pattern: /Unsupported read query kind 'unknownQuery'/i },
        { label: "repositories (unsupported in webapp)", body: { kind: "repositories" }, pattern: /Unsupported read query kind 'repositories'/i },
        { label: "repositories with project", body: { kind: "repositories", project: "project_1" }, pattern: /Unsupported read query kind 'repositories'/i },
        { label: "products (unsupported in webapp)", body: { kind: "products" }, pattern: /Unsupported read query kind 'products'/i },
        { label: "products with project", body: { kind: "products", project: "project_1" }, pattern: /Unsupported read query kind 'products'/i },
        { label: "builds", body: { kind: "builds" }, pattern: /Unsupported read query kind 'builds'/i },
        { label: "build", body: { kind: "build", id: "build_1" }, pattern: /Unsupported read query kind 'build'/i },
        { label: "releases", body: { kind: "releases" }, pattern: /Unsupported read query kind 'releases'/i },
        { label: "prototype toString", body: { kind: "toString" }, pattern: /Unsupported read query kind 'toString'/i },
        { label: "prototype constructor", body: { kind: "constructor" }, pattern: /Unsupported read query kind 'constructor'/i },
        { label: "missing required task id", body: { kind: "task" }, pattern: /Choose a valid task ID/i },
        { label: "leading dash id", body: { kind: "task", id: "-bad" }, pattern: /cannot start with '-'/i },
        { label: "limit out of range high", body: { kind: "tasks", limit: 201 }, pattern: /Page size must be 1-200/i },
        { label: "limit out of range low", body: { kind: "tasks", limit: 0 }, pattern: /Page size must be 1-200/i },
        { label: "limit wrong type", body: { kind: "tasks", limit: "50" }, pattern: /Page size must be 1-200/i },
      ];

      for (const tc of invalidPayloads) {
        const res =
          tc.raw !== undefined
            ? await postRaw(baseUrl, "/api/query", tc.raw)
            : await postJson<ErrorEnvelope>(baseUrl, "/api/query", tc.body);
        assertCleanHttp400(res, tc.pattern);
      }

      // Subscription endpoint also rejects unsupported/missing query kinds before dispatch
      for (const badSub of [
        { queries: [{ kind: "repositories" }] },
        { queries: [{ kind: "products" }] },
        { queries: [{}] },
        { queries: "not-an-array" },
      ]) {
        const res = await postJson<ErrorEnvelope>(baseUrl, "/api/subscriptions", badSub);
        assertCleanHttp400(res);
      }

      // Confirm zero CLI spawns or observer frames occurred during all invalid requests
      expect(readLogEntries(logPath).length).toBe(baselineCalls);

      // Valid paginated reads still dispatch cleanly and return expected pages
      const page1 = await postJson<
        QueryEnvelope<{ items: Array<{ id: string }>; total: number; next_cursor: string | null }>
      >(baseUrl, "/api/query", { kind: "tasks", project: "project_1", limit: 2 });
      expect(page1.status).toBe(200);
      expect(page1.data.ok).toBe(true);
      expect(page1.data.response?.data.items.map((t) => t.id)).toEqual(["task_01", "task_02"]);
      expect(page1.data.response?.data.next_cursor).toBe("page_2");

      const page2 = await postJson<
        QueryEnvelope<{ items: Array<{ id: string }>; total: number; next_cursor: string | null }>
      >(baseUrl, "/api/query", {
        kind: "tasks",
        project: "project_1",
        limit: 2,
        cursor: "page_2",
      });
      expect(page2.status).toBe(200);
      expect(page2.data.response?.data.items.map((t) => t.id)).toEqual(["task_03"]);
      expect(page2.data.response?.data.next_cursor).toBeNull();

      const discPage = await postJson<
        QueryEnvelope<{ items: Array<{ id: string }>; next_cursor: string | null }>
      >(baseUrl, "/api/query", {
        kind: "discussion",
        id: "task_01",
        limit: 2,
        cursor: "disc_2",
      });
      expect(discPage.status).toBe(200);
      expect(discPage.data.response?.data.items.map((e) => e.id)).toEqual(["entry_03"]);

      const eventsPage = await postJson<
        QueryEnvelope<{ items: Array<{ sequence: number; cursor_received: string | null }> }>
      >(baseUrl, "/api/query", {
        kind: "events",
        project: "project_1",
        limit: 5,
        cursor: "seq_10",
      });
      expect(eventsPage.status).toBe(200);
      expect(eventsPage.data.response?.data.items[0]?.cursor_received).toBe("seq_10");
    } finally {
      await server.stop();
    }
  });

  it("blocks invalid queries before direct CLI fallback and passes exact pagination flags on valid reads", async () => {
    const storeRoot = path.join(tmpRoot, "store-fallback");
    const logPath = path.join(tmpRoot, "fallback-cli.ndjson");
    const fakeCli = writeFakeAgentCli(tmpRoot, "fake-agent-cli-fallback", logPath, {
      failObserve: true,
    });

    const server = new FoundationLocalServer({ port: 0, initialPreview: false, storeRoot });
    const { url: baseUrl } = await server.start();

    try {
      const connectRes = await postJson<{ ok: boolean }>(baseUrl, "/api/connect", {
        preview: false,
        settings: { executable: fakeCli, configuration: "" },
      });
      expect(connectRes.status).toBe(200);
      expect(connectRes.data.ok).toBe(true);

      const baselineCalls = readLogEntries(logPath).length;

      for (const body of [{}, { kind: "unknown" }, { kind: "repositories" }, { kind: "products" }]) {
        const res = await postJson<ErrorEnvelope>(baseUrl, "/api/query", body);
        assertCleanHttp400(res);
      }

      expect(readLogEntries(logPath).length).toBe(baselineCalls);

      // Direct fallback paginated read preserves --limit and --cursor
      const tasksPage2 = await postJson<
        QueryEnvelope<{ items: Array<{ id: string }>; next_cursor: string | null }>
      >(baseUrl, "/api/query", {
        kind: "tasks",
        project: "project_1",
        limit: 2,
        cursor: "page_2",
      });
      expect(tasksPage2.status).toBe(200);
      expect(tasksPage2.data.response?.data.items.map((t) => t.id)).toEqual(["task_03"]);

      const eventsPage = await postJson<
        QueryEnvelope<{ items: Array<{ cursor_received: string | null; limit: number }> }>
      >(baseUrl, "/api/query", {
        kind: "events",
        project: "project_1",
        limit: 10,
        cursor: "seq_10",
      });
      expect(eventsPage.status).toBe(200);
      expect(eventsPage.data.response?.data.items[0]).toEqual({
        sequence: 11,
        topic: "task",
        cursor_received: "seq_10",
        limit: 10,
      });

      const afterCalls = readLogEntries(logPath).slice(baselineCalls);
      const taskSpawn = afterCalls.find(
        (e) => e.type === "spawn" && Array.isArray(e.cmd) && e.cmd[0] === "task" && e.cmd[1] === "list",
      );
      expect(taskSpawn?.cmd).toEqual([
        "task",
        "list",
        "--project",
        "project_1",
        "--limit",
        "2",
        "--cursor",
        "page_2",
      ]);

      const watchSpawn = afterCalls.find(
        (e) => e.type === "spawn" && Array.isArray(e.cmd) && e.cmd[0] === "watch",
      );
      expect(watchSpawn?.cmd).toEqual([
        "watch",
        "--once",
        "--project",
        "project_1",
        "--limit",
        "10",
        "--since",
        "seq_10",
      ]);
    } finally {
      await server.stop();
    }
  });

  it("enforces the same HTTP 400 validation in preview and disconnected modes while keeping valid paginated and offline reads working", async () => {
    const previewServer = new FoundationLocalServer({
      port: 0,
      initialPreview: true,
      storeRoot: path.join(tmpRoot, "store-preview"),
    });
    const { url: previewUrl } = await previewServer.start();

    const disconnectedServer = new FoundationLocalServer({
      port: 0,
      initialPreview: false,
      storeRoot: path.join(tmpRoot, "store-disconnected"),
    });
    const { url: disconnectedUrl } = await disconnectedServer.start();

    try {
      for (const baseUrl of [previewUrl, disconnectedUrl]) {
        for (const body of [{}, { kind: "unknown" }, { kind: "repositories" }, { kind: "products" }]) {
          const res = await postJson<ErrorEnvelope>(baseUrl, "/api/query", body);
          assertCleanHttp400(res);
        }
      }

      // Preview paginated reads still paginate cleanly across cursors
      const discPage1 = await postJson<
        QueryEnvelope<{ items: unknown[]; total: number; next_cursor: string | null }>
      >(previewUrl, "/api/query", {
        kind: "discussion",
        id: PREVIEW_IDS.taskOnboarding,
        limit: 25,
      });
      expect(discPage1.status).toBe(200);
      expect(discPage1.data.response?.data.items).toHaveLength(25);
      expect(discPage1.data.response?.data.total).toBe(60);
      expect(discPage1.data.response?.data.next_cursor).toBe("25");

      const discPage3 = await postJson<
        QueryEnvelope<{ items: unknown[]; total: number; next_cursor: string | null }>
      >(previewUrl, "/api/query", {
        kind: "discussion",
        id: PREVIEW_IDS.taskOnboarding,
        limit: 25,
        cursor: "50",
      });
      expect(discPage3.status).toBe(200);
      expect(discPage3.data.response?.data.items).toHaveLength(10);
      expect(discPage3.data.response?.data.next_cursor).toBeNull();

      const inboxPage2 = await postJson<
        QueryEnvelope<{ items: unknown[]; total: number; next_cursor: string | null }>
      >(previewUrl, "/api/query", {
        kind: "inbox",
        limit: 30,
        cursor: "30",
      });
      expect(inboxPage2.status).toBe(200);
      expect(inboxPage2.data.response?.data.items).toHaveLength(30);
      expect(inboxPage2.data.response?.data.next_cursor).toBe("60");

      // Disconnected mode still allows valid offline guides/doctor and returns prerequisite for valid connected-only queries
      const offlineGuides = await postJson<QueryEnvelope<{ items: unknown[] }>>(
        disconnectedUrl,
        "/api/query",
        { kind: "guides" },
      );
      expect(offlineGuides.status).toBe(200);
      expect(offlineGuides.data.response?.data.items.length).toBeGreaterThan(0);

      const disconnectedTasks = await postJson<ErrorEnvelope>(disconnectedUrl, "/api/query", {
        kind: "tasks",
      });
      expect(disconnectedTasks.status).toBe(400);
      expect(disconnectedTasks.data.error?.code).toBe("prerequisite");
    } finally {
      await previewServer.stop();
      await disconnectedServer.stop();
    }
  });
});
