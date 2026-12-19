// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FoundationLocalServer } from "../server/appServer";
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

  it("gates sessionRepair on fresh matching diagnostics and rejects invalid, missing, or mismatched requests", async () => {
    // 1. Reason-only sessionRepair is rejected locally before dispatch
    const reasonOnly = await post<{ ok: boolean; error: { code: string; message: string } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "sessionRepair",
          target: PREVIEW_IDS.ember,
          body: { reason: "Reason only" },
        },
      },
    );
    expect(reasonOnly.status).toBe(400);
    expect(reasonOnly.data.ok).toBe(false);
    expect(reasonOnly.data.error.code).toBe("invalid");
    expect(reasonOnly.data.error.message).toMatch(/no fence cleanup occurred/i);

    // 2. Request fresh diagnostic inspection for Ember (inert closed-session fixture)
    const emberRefresh = await post<{
      ok: boolean;
      response: { data: { id: string; state: string } };
    }>("/api/mutate", {
      mutation: { kind: "diagnosticRefresh", target: PREVIEW_IDS.ember },
    });
    expect(emberRefresh.status).toBe(200);
    const emberDiagOpId = emberRefresh.data.response.data.id;

    // 3. Mismatched target (using Ember's inspection ID for Atlas) is rejected
    const targetMismatch = await post<{ ok: boolean; error: { code: string; message: string } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "sessionRepair",
          target: PREVIEW_IDS.atlas,
          inspectionID: emberDiagOpId,
          body: {
            session_id: PREVIEW_IDS.previewClosedSession,
            expected_fence: PREVIEW_IDS.previewClosedFence,
            reason: "Wrong target",
          },
        },
      },
    );
    expect(targetMismatch.status).toBe(400);
    expect(targetMismatch.data.ok).toBe(false);
    expect(targetMismatch.data.error.message).toMatch(/no fence cleanup occurred/i);

    // 4. Non-canonical uppercase expected_fence is rejected
    const uppercaseFence = await post<{ ok: boolean; error: { code: string } }>("/api/mutate", {
      mutation: {
        kind: "sessionRepair",
        target: PREVIEW_IDS.ember,
        inspectionID: emberDiagOpId,
        body: {
          session_id: PREVIEW_IDS.previewClosedSession,
          expected_fence: PREVIEW_IDS.previewClosedFence.toUpperCase(),
          reason: "Non-canonical hash",
        },
      },
    });
    expect(uppercaseFence.status).toBe(400);
    expect(uppercaseFence.data.error.code).toBe("invalid");

    // 5. Atlas diagnostic refresh has no fence -> rejected
    const atlasRefresh = await post<{ ok: boolean; response: { data: { id: string } } }>(
      "/api/mutate",
      {
        mutation: { kind: "diagnosticRefresh", target: PREVIEW_IDS.atlas },
      },
    );
    const atlasDiagOpId = atlasRefresh.data.response.data.id;
    const noFenceRepair = await post<{ ok: boolean; error: { code: string } }>("/api/mutate", {
      mutation: {
        kind: "sessionRepair",
        target: PREVIEW_IDS.atlas,
        inspectionID: atlasDiagOpId,
        body: {
          session_id: PREVIEW_IDS.previewClosedSession,
          expected_fence: PREVIEW_IDS.previewClosedFence,
          reason: "No fence on Atlas",
        },
      },
    });
    expect(noFenceRepair.status).toBe(400);
    expect(noFenceRepair.data.error.code).toBe("prerequisite");

    // 6. Valid Founder sessionRepair bound to Ember's fresh diagnostic succeeds and queues repair
    const validRepair = await post<{
      ok: boolean;
      response: {
        data: {
          id: string;
          kind: string;
          state: string;
          session_id: string;
          expected_fence: string;
          reason: string;
        };
      };
    }>("/api/mutate", {
      mutation: {
        kind: "sessionRepair",
        target: PREVIEW_IDS.ember,
        inspectionID: emberDiagOpId,
        body: {
          session_id: PREVIEW_IDS.previewClosedSession,
          expected_fence: PREVIEW_IDS.previewClosedFence,
          reason: "Recover exact inert closed session",
        },
      },
    });
    expect(validRepair.status).toBe(200);
    expect(validRepair.data.ok).toBe(true);
    expect(validRepair.data.response.data.kind).toBe("session-recovery");
    expect(validRepair.data.response.data.state).toBe("queued");
    expect(validRepair.data.response.data.session_id).toBe(PREVIEW_IDS.previewClosedSession);
    expect(validRepair.data.response.data.expected_fence).toBe(PREVIEW_IDS.previewClosedFence);
    expect(validRepair.data.response.data.reason).toBe("Recover exact inert closed session");
  });

  it("blocks sessionRepair when server_observed_at is missing and preserves uncertain proposals across timeout and exact replay", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fdn-ui-repair-stub-"));
    const storeRoot = path.join(tmpDir, "store");
    const logPath = path.join(tmpDir, "repair-calls.log");
    const statePath = path.join(tmpDir, "stub-state.json");
    const cliPath = path.join(tmpDir, "stub-agent-cli.mjs");

    const founderId = "agent_ffffffffffffffffffffffffffffffff";
    const targetId = "agent_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const sessionId = "session_11111111111111111111111111111111";
    const fenceSha = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const opMissingClock = "agent_operation_missing_clock_01";
    const opFresh = "agent_operation_fresh_clock_01";

    const futureBase = Math.floor(Date.now() / 1000) + 7200;
    const nowSec = Math.floor(Date.now() / 1000);

    fs.writeFileSync(
      statePath,
      JSON.stringify({ repairAttempts: 0, expireFreshOp: false }),
      "utf8",
    );

    const stubSource = `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
const stripped = [];
let opId = "";
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--config" || args[i] === "--expected-revision" || args[i] === "--timeout") { i++; continue; }
  if (args[i] === "--json" || args[i] === "--non-interactive") { continue; }
  if (args[i] === "--operation-id") { opId = args[i + 1] || ""; i++; continue; }
  stripped.push(args[i]);
}
const cmd = stripped.join(" ");
const writeOut = (obj, exitCode = 0) => {
  process.stdout.write(JSON.stringify(obj) + "\\n");
  process.exit(exitCode);
};
if (cmd === "observe") {
  // Decline observer so LocalCLIAdapter falls back to direct CLI invocation
  process.exit(1);
}
if (cmd === "--version") {
  writeOut({ ok: true, data: { api_version: 2, schema_version: 2, version: "0.3.85" }, warnings: [] });
}
if (cmd === "help") {
  writeOut({ ok: true, data: { commands: ["agent", "status", "identity"] }, warnings: [] });
}
if (cmd === "agent identity") {
  writeOut({ ok: true, data: { instance_id: "inst_stub", agent_id: ${JSON.stringify(founderId)}, device_id: "dev_stub", generation: 1 }, warnings: [] });
}
if (cmd === "status") {
  writeOut({ ok: true, data: { id: ${JSON.stringify(founderId)}, name: "StubFounder", mode: "manual", revision: 1, founder: true, active: true }, warnings: [] });
}
if (cmd.startsWith("agent operation ")) {
  const id = stripped[2];
  const st = JSON.parse(fs.readFileSync(${JSON.stringify(statePath)}, "utf8"));
  if (id === ${JSON.stringify(opMissingClock)}) {
    writeOut({
      ok: true,
      data: {
        version: 1,
        id,
        revision: 3,
        kind: "diagnostics",
        requester_id: ${JSON.stringify(founderId)},
        target_id: ${JSON.stringify(targetId)},
        state: "refreshed",
        reason: "Missing server_observed_at fixture",
        created_at: ${futureBase},
        expires_at: ${futureBase + 900},
        started_at: ${futureBase + 1},
        finished_at: ${futureBase + 2},
        result: {
          code: "observations-collected",
          captured_at: ${futureBase + 2},
          mode_at_check: "manual",
          automation_may_resume: false,
          observation: {
            observed_at: ${futureBase + 2},
            work_slot: "free",
            session_fence: {
              session_id: ${JSON.stringify(sessionId)},
              fingerprint: ${JSON.stringify(fenceSha)},
              cleanup_proven: true,
              session_state: "closed",
              recovery_state: "recoverable",
            },
          },
        },
      },
      warnings: [],
    });
  }
  if (id === ${JSON.stringify(opFresh)}) {
    writeOut({
      ok: true,
      data: {
        version: 1,
        id,
        revision: 3,
        kind: "diagnostics",
        requester_id: ${JSON.stringify(founderId)},
        target_id: ${JSON.stringify(targetId)},
        state: st.expireFreshOp ? "expired" : "refreshed",
        reason: "Fresh server clock fixture",
        created_at: ${nowSec - 10},
        expires_at: ${nowSec + 890},
        started_at: ${nowSec - 9},
        finished_at: ${nowSec - 8},
        server_observed_at: st.expireFreshOp ? ${nowSec + 900} : ${nowSec},
        result: {
          code: st.expireFreshOp ? "operation-expired" : "observations-collected",
          captured_at: ${nowSec - 8},
          mode_at_check: "manual",
          automation_may_resume: false,
          observation: {
            observed_at: ${nowSec - 8},
            work_slot: "free",
            session_fence: {
              session_id: ${JSON.stringify(sessionId)},
              fingerprint: ${JSON.stringify(fenceSha)},
              cleanup_proven: true,
              session_state: "closed",
              recovery_state: "recoverable",
            },
          },
        },
      },
      warnings: [],
    });
  }
}
if (stripped[0] === "agent" && stripped[1] === "repair") {
  const stdinText = fs.readFileSync(0, "utf8");
  fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ opId, target: stripped[2], body: JSON.parse(stdinText) }) + "\\n");
  const st = JSON.parse(fs.readFileSync(${JSON.stringify(statePath)}, "utf8"));
  st.repairAttempts += 1;
  if (st.repairAttempts === 1) {
    st.expireFreshOp = true;
    fs.writeFileSync(${JSON.stringify(statePath)}, JSON.stringify(st), "utf8");
    writeOut({
      ok: false,
      error: {
        code: "unavailable",
        message: "CLI command timed out. Preserve any operation proposal for reconciliation.",
        retryable: true,
      },
    }, 1);
  }
  fs.writeFileSync(${JSON.stringify(statePath)}, JSON.stringify(st), "utf8");
  writeOut({
    ok: true,
    operation_id: opId,
    data: {
      version: 1,
      id: "agent_operation_repair_replayed_01",
      revision: 1,
      kind: "session-recovery",
      requester_id: ${JSON.stringify(founderId)},
      target_id: stripped[2],
      state: "queued",
      session_id: ${JSON.stringify(sessionId)},
      expected_fence: ${JSON.stringify(fenceSha)},
      reason: "Recover inert closed fence",
      created_at: ${nowSec},
      expires_at: ${nowSec + 900},
      server_observed_at: ${nowSec},
    },
    warnings: [],
  });
}
writeOut({ ok: false, error: { code: "not-found", message: "unhandled stub command: " + cmd, retryable: false } }, 1);
`;
    fs.writeFileSync(cliPath, stubSource, { mode: 0o700 });

    const localServer = new FoundationLocalServer({ port: 0, storeRoot });
    try {
      const bound = await localServer.start();
      await localServer.connect({
        preview: false,
        settings: { executable: cliPath, configuration: "" },
      });

      const localPost = async <T>(p: string, b: unknown) => {
        const res = await fetch(`${bound.url}${p}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(b),
        });
        return { status: res.status, data: (await res.json()) as T };
      };

      // 1. Missing server_observed_at must be rejected before invoking agent repair
      const missingClockRes = await localPost<{
        ok: boolean;
        error: { code: string; message: string };
      }>("/api/mutate", {
        mutation: {
          kind: "sessionRepair",
          target: targetId,
          inspectionID: opMissingClock,
          body: {
            session_id: sessionId,
            expected_fence: fenceSha,
            reason: "Missing server clock must not dispatch",
          },
        },
      });
      expect(missingClockRes.status).toBe(400);
      expect(missingClockRes.data.ok).toBe(false);
      expect(missingClockRes.data.error.code).toBe("invalid");
      expect(missingClockRes.data.error.message).toMatch(/server-clock|server_observed_at/i);
      expect(fs.existsSync(logPath)).toBe(false);

      // 2. Timeout during agent repair records an uncertain proposal (NOT rejected)
      const uncertainOpId = "ui_repair_timeout_srv_01";
      const repairMutation = {
        kind: "sessionRepair",
        target: targetId,
        inspectionID: opFresh,
        body: {
          session_id: sessionId,
          expected_fence: fenceSha,
          reason: "Recover inert closed fence",
        },
      };
      const timedOutRes = await localPost<{
        ok: boolean;
        error: { code: string; message: string };
        proposal: { id: string; state: string };
        snapshot: { unresolvedCount: number };
      }>("/api/mutate", {
        mutation: repairMutation,
        operationId: uncertainOpId,
      });
      expect(timedOutRes.status).toBe(400);
      expect(timedOutRes.data.ok).toBe(false);
      expect(timedOutRes.data.error.code).toBe("unavailable");
      expect(timedOutRes.data.proposal.id).toBe(uncertainOpId);
      expect(timedOutRes.data.proposal.state).toBe("uncertain");
      expect(timedOutRes.data.snapshot.unresolvedCount).toBe(1);

      // 3. Replaying the exact uncertain proposal ID reconciles cleanly even after diagnostic expires
      const replayRes = await localPost<{
        ok: boolean;
        proposal: { id: string; state: string };
        response: { data: { id: string; state: string } };
        snapshot: { unresolvedCount: number };
      }>("/api/mutate", {
        mutation: repairMutation,
        operationId: uncertainOpId,
      });
      expect(replayRes.status).toBe(200);
      expect(replayRes.data.ok).toBe(true);
      expect(replayRes.data.proposal.id).toBe(uncertainOpId);
      expect(replayRes.data.proposal.state).toBe("accepted");
      expect(replayRes.data.response.data.id).toBe("agent_operation_repair_replayed_01");
      expect(replayRes.data.snapshot.unresolvedCount).toBe(0);

      const repairCalls = fs
        .readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { opId: string });
      expect(repairCalls.map((c) => c.opId)).toEqual([uncertainOpId, uncertainOpId]);
    } finally {
      await localServer.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);
});
