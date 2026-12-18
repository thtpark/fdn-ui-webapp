// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FoundationLocalServer } from "../server/appServer";
import { LocalCLIAdapter } from "../server/cliClient";
import { PREVIEW_IDS } from "../shared/previewData";

describe("PreviewCLI & Localhost REST API", () => {
  let server: FoundationLocalServer;
  let baseUrl = "";

  beforeAll(async () => {
    server = new FoundationLocalServer({ port: 0, initialPreview: true });
    const bound = await server.start();
    baseUrl = bound.url;
  });

  afterAll(async () => {
    await server.stop();
  });

  async function post<T>(path: string, body: unknown): Promise<{ status: number; data: T }> {
    const res = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, data: (await res.json()) as T };
  }

  it("loads preview dataset including 60 discussions per task and 144 messages", async () => {
    const tasks = await post<{ ok: boolean; response: { data: { items: unknown[] } } }>(
      "/api/query",
      { kind: "tasks", limit: 200 },
    );
    expect(tasks.status).toBe(200);
    expect(tasks.data.response.data.items.length).toBeGreaterThanOrEqual(3);

    const disc = await post<{ ok: boolean; response: { data: { total: number; items: unknown[] } } }>(
      "/api/query",
      { kind: "discussion", id: PREVIEW_IDS.taskOnboarding, limit: 50 },
    );
    expect(disc.status).toBe(200);
    expect(disc.data.response.data.total).toBe(60);
    expect(disc.data.response.data.items.length).toBe(50);

    const rooms = await post<{ ok: boolean; response: { data: { items: unknown[] } } }>(
      "/api/query",
      { kind: "rooms" },
    );
    expect(rooms.data.response.data.items.length).toBe(4);
  });

  it("records durable proposals and enforces operation ID idempotency", async () => {
    const opId = "ui_test_idempotent_01";
    const mutation = {
      kind: "taskCreate",
      body: {
        title: "Verify Ubuntu Electron packaging",
        project_id: PREVIEW_IDS.project,
        assignee_id: PREVIEW_IDS.atlas,
        status: "todo",
      },
    };

    const first = await post<{ ok: boolean; proposal: { id: string; state: string } }>(
      "/api/mutate",
      { mutation, operationId: opId },
    );
    expect(first.status).toBe(200);
    expect(first.data.proposal.id).toBe(opId);
    expect(first.data.proposal.state).toBe("accepted");

    // Replaying exact same operationId + mutation succeeds cleanly
    const replay = await post<{ ok: boolean; response: { warnings: string[] } }>("/api/mutate", {
      mutation,
      operationId: opId,
    });
    expect(replay.status).toBe(200);
    expect(replay.data.response.warnings.some((w) => w.includes("Replayed"))).toBe(true);

    // Reusing same operationId for a different mutation conflicts (400/conflict)
    const conflict = await post<{ ok: boolean; error: { code: string } }>("/api/mutate", {
      mutation: { kind: "taskCreate", body: { title: "Different task" } },
      operationId: opId,
    });
    expect(conflict.data.ok).toBe(false);
    expect(conflict.data.error.code).toBe("conflict");
  });

  it("enforces typed accept and rework verification, stale conflicts, and authorization in Preview API", async () => {
    const isolated = new FoundationLocalServer({ port: 0, initialPreview: true });
    const bound = await isolated.start();
    const postIso = async <T>(p: string, body: unknown): Promise<{ status: number; data: T }> => {
      const res = await fetch(`${bound.url}${p}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: (await res.json()) as T };
    };

    try {
      const beforeRes = await postIso<{
        ok: boolean;
        response: { data: Record<string, unknown> };
      }>("/api/query", { kind: "task", id: PREVIEW_IDS.taskOnboarding });
      const beforeTask = beforeRes.data.response.data;
      expect(beforeTask.status).toBe("completed");
      expect(beforeTask.spec_generation).toBe(2);
      expect(beforeTask.result_generation).toBe(1);
      expect(beforeTask.revision).toBe(5);

      // Legacy unsupported fields must be rejected without changing state
      const legacy = await postIso<{ ok: boolean; error: { code: string } }>("/api/mutate", {
        mutation: {
          kind: "taskChange",
          target: PREVIEW_IDS.taskOnboarding,
          revision: 5,
          body: { status: "done", verified: true, verification_note: "legacy" },
        },
        operationId: "ui_verify_legacy_reject",
      });
      expect(legacy.status).toBe(400);
      expect(legacy.data.ok).toBe(false);
      expect(legacy.data.error.code).toBe("invalid");

      // Stale revision must fail visibly without changing state
      const staleRev = await postIso<{ ok: boolean; error: { code: string } }>("/api/mutate", {
        mutation: {
          kind: "taskChange",
          target: PREVIEW_IDS.taskOnboarding,
          revision: 4,
          body: {
            kind: "verify",
            spec_generation: 2,
            result_generation: 1,
            decision: "rework",
            reason: "Stale revision check",
          },
        },
        operationId: "ui_verify_stale_rev",
      });
      expect(staleRev.status).toBe(400);
      expect(staleRev.data.error.code).toBe("conflict");

      // Stale result_generation must fail visibly without changing state
      const staleGen = await postIso<{ ok: boolean; error: { code: string } }>("/api/mutate", {
        mutation: {
          kind: "taskChange",
          target: PREVIEW_IDS.taskOnboarding,
          revision: 5,
          body: {
            kind: "verify",
            spec_generation: 2,
            result_generation: 99,
            decision: "accept",
            reason: "Stale generation check",
          },
        },
        operationId: "ui_verify_stale_gen",
      });
      expect(staleGen.status).toBe(400);
      expect(staleGen.data.error.code).toBe("conflict");

      // Valid rework reopens todo, increments spec_generation, and posts rework feedback
      const rework = await postIso<{
        ok: boolean;
        response: { data: Record<string, unknown> };
      }>("/api/mutate", {
        mutation: {
          kind: "taskChange",
          target: PREVIEW_IDS.taskOnboarding,
          revision: 5,
          body: {
            kind: "verify",
            spec_generation: 2,
            result_generation: 1,
            decision: "rework",
            reason: "Add regression tests for stale conflict handling.",
          },
        },
        operationId: "ui_verify_rework_1",
      });
      expect(rework.status).toBe(200);
      expect(rework.data.ok).toBe(true);
      expect(rework.data.response.data.status).toBe("todo");
      expect(rework.data.response.data.spec_generation).toBe(3);
      expect(rework.data.response.data.result_generation).toBe(1);
      expect(rework.data.response.data.decision).toBeUndefined();
      expect(rework.data.response.data.verified).toBeUndefined();

      const discRes = await postIso<{
        ok: boolean;
        response: { data: { items: Array<Record<string, unknown>> } };
      }>("/api/query", { kind: "discussion", id: PREVIEW_IDS.taskOnboarding, limit: 50 });
      const topEntry = discRes.data.response.data.items[0];
      expect(String(topEntry.body)).toContain(
        "Verification of result 1, rework: Add regression tests for stale conflict handling.",
      );
      expect((topEntry.review as Record<string, unknown>)?.decision).toBe("rework");

      // Simulate worker delivering result v2 on spec v3
      const nextResult = await postIso<{
        ok: boolean;
        response: { data: Record<string, unknown> };
      }>("/api/mutate", {
        mutation: {
          kind: "taskChange",
          target: PREVIEW_IDS.taskOnboarding,
          revision: Number(rework.data.response.data.revision),
          body: {
            status: "completed",
            result_generation: 2,
            result: {
              spec_generation: 3,
              summary: "Added regression tests for stale conflicts.",
              evidence: ["vitest passed"],
            },
          },
        },
        operationId: "ui_verify_next_result_2",
      });
      expect(nextResult.status).toBe(200);
      const revForAccept = Number(nextResult.data.response.data.revision);

      // Independent acceptance transitions task to done with verification metadata
      const accept = await postIso<{
        ok: boolean;
        response: { data: Record<string, unknown> };
      }>("/api/mutate", {
        mutation: {
          kind: "taskChange",
          target: PREVIEW_IDS.taskOnboarding,
          revision: revForAccept,
          body: {
            kind: "verify",
            spec_generation: 3,
            result_generation: 2,
            decision: "accept",
            reason: "Verified rework feedback addressed and checks passed.",
          },
        },
        operationId: "ui_verify_accept_2",
      });
      expect(accept.status).toBe(200);
      expect(accept.data.response.data.status).toBe("done");
      expect(
        (accept.data.response.data.verification as Record<string, unknown>)?.result_generation,
      ).toBe(2);

      // Unauthorized verification (independent_verification when current actor is assignee) fails cleanly
      const selfTask = await postIso<{
        ok: boolean;
        response: { data: Record<string, unknown> };
      }>("/api/mutate", {
        mutation: {
          kind: "taskCreate",
          body: {
            title: "Self assigned task",
            project_id: PREVIEW_IDS.project,
            assignee_id: PREVIEW_IDS.mira,
            status: "completed",
          },
        },
        operationId: "ui_verify_create_self",
      });
      const selfTaskId = String(selfTask.data.response.data.id);
      const seededSelf = await postIso<{
        ok: boolean;
        response: { data: Record<string, unknown> };
      }>("/api/mutate", {
        mutation: {
          kind: "taskChange",
          target: selfTaskId,
          body: {
            status: "completed",
            result_generation: 1,
            result: { spec_generation: 1, summary: "Done by Mira" },
            policy: { independent_verification: true, required_actors: [] },
          },
        },
        operationId: "ui_verify_seed_self",
      });
      const selfRev = Number(seededSelf.data.response.data.revision);
      const denied = await postIso<{ ok: boolean; error: { code: string; message: string } }>(
        "/api/mutate",
        {
          mutation: {
            kind: "taskChange",
            target: selfTaskId,
            revision: selfRev,
            body: {
              kind: "verify",
              spec_generation: 1,
              result_generation: 1,
              decision: "accept",
              reason: "Self accept attempt",
            },
          },
          operationId: "ui_verify_denied_self",
        },
      );
      expect(denied.status).toBe(400);
      expect(denied.data.error.code).toBe("permission-denied");
      const afterDenied = await postIso<{
        ok: boolean;
        response: { data: Record<string, unknown> };
      }>("/api/query", { kind: "task", id: selfTaskId });
      expect(afterDenied.data.response.data.status).toBe("completed");
      expect(afterDenied.data.response.data.revision).toBe(selfRev);
    } finally {
      await isolated.stop();
    }
  });

  it("passes strict typed task verify JSON over stdin to LocalCLIAdapter for accept and rework", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fdn-verify-cli-"));
    const scriptPath = path.join(tmpDir, "strict-agent-cli.mjs");
    const logPath = path.join(tmpDir, "invocations.jsonl");

    const script = `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
const stdin = fs.readFileSync(0, "utf8");
const opIdx = args.indexOf("--operation-id");
const opId = opIdx >= 0 ? args[opIdx + 1] : "op_missing";
const revIdx = args.indexOf("--expected-rev");
const expectedRev = revIdx >= 0 ? Number(args[revIdx + 1]) : null;
const body = stdin.trim() ? JSON.parse(stdin) : {};
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ args, expectedRev, body }) + "\\n");

const allowed = new Set(["kind", "spec_generation", "result_generation", "decision", "reason"]);
const unknown = Object.keys(body).filter((k) => !allowed.has(k));
if (body.kind !== "verify" || unknown.length > 0) {
  process.stdout.write(JSON.stringify({ ok: false, operation_id: opId, warnings: [], error: { code: "invalid", message: "invalid JSON or unknown fields: " + unknown.join(","), retryable: false } }));
  process.exit(2);
}
if (expectedRev === 999 || body.result_generation === 999) {
  process.stdout.write(JSON.stringify({ ok: false, operation_id: opId, warnings: [], error: { code: "conflict", message: "specification or result changed", retryable: false } }));
  process.exit(5);
}
if (body.reason === "UNAUTHORIZED") {
  process.stdout.write(JSON.stringify({ ok: false, operation_id: opId, warnings: [], error: { code: "permission-denied", message: "actor does not satisfy current verification authority/policy", retryable: false } }));
  process.exit(4);
}
process.stdout.write(JSON.stringify({
  ok: true,
  operation_id: opId,
  warnings: [],
  data: {
    id: args[args.length - 3],
    status: body.decision === "rework" ? "todo" : "done",
    spec_generation: body.decision === "rework" ? body.spec_generation + 1 : body.spec_generation,
    result_generation: body.result_generation,
  },
}));
`;
    fs.writeFileSync(scriptPath, script, { mode: 0o700 });

    const adapter = new LocalCLIAdapter({ executable: scriptPath, configuration: "" });
    try {
      const reworkRes = await adapter.mutate(
        {
          kind: "taskChange",
          target: "task_1234567890abcdef1234567890abcdef",
          revision: 5,
          body: {
            kind: "verify",
            spec_generation: 2,
            result_generation: 1,
            decision: "rework",
            reason: "Please fix missing check",
          },
        },
        "ui_cli_rework_1",
      );
      expect((reworkRes.data as Record<string, unknown>).status).toBe("todo");

      const acceptRes = await adapter.mutate(
        {
          kind: "taskChange",
          target: "task_1234567890abcdef1234567890abcdef",
          revision: 7,
          body: {
            kind: "verify",
            spec_generation: 3,
            result_generation: 2,
            decision: "accept",
            reason: "All acceptance checks verified",
          },
        },
        "ui_cli_accept_2",
      );
      expect((acceptRes.data as Record<string, unknown>).status).toBe("done");

      await expect(
        adapter.mutate(
          {
            kind: "taskChange",
            target: "task_1234567890abcdef1234567890abcdef",
            revision: 7,
            body: {
              kind: "verify",
              spec_generation: 3,
              result_generation: 999,
              decision: "accept",
              reason: "Stale attempt",
            },
          },
          "ui_cli_stale_3",
        ),
      ).rejects.toMatchObject({ code: "conflict", message: "specification or result changed" });

      await expect(
        adapter.mutate(
          {
            kind: "taskChange",
            target: "task_1234567890abcdef1234567890abcdef",
            revision: 7,
            body: {
              kind: "verify",
              spec_generation: 3,
              result_generation: 2,
              decision: "accept",
              reason: "UNAUTHORIZED",
            },
          },
          "ui_cli_denied_4",
        ),
      ).rejects.toMatchObject({ code: "permission-denied" });

      const logged = fs
        .readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { args: string[]; expectedRev: number; body: Record<string, unknown> });
      expect(logged).toHaveLength(4);
      expect(logged[0].expectedRev).toBe(5);
      expect(logged[0].body).toEqual({
        kind: "verify",
        spec_generation: 2,
        result_generation: 1,
        decision: "rework",
        reason: "Please fix missing check",
      });
      expect(logged[1].expectedRev).toBe(7);
      expect(logged[1].body).toEqual({
        kind: "verify",
        spec_generation: 3,
        result_generation: 2,
        decision: "accept",
        reason: "All acceptance checks verified",
      });
    } finally {
      await adapter.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
