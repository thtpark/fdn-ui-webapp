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

  it("blocks sessionRepair on missing server_observed_at, blocks expired-diagnostic reconciliation on timeout-before-acceptance while preserving uncertain state, and allows reconciliation with fresh matching diagnostics", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fdn-ui-repair-stub-"));
    const storeRoot = path.join(tmpDir, "store");
    const logPath = path.join(tmpDir, "repair-calls.log");
    const statePath = path.join(tmpDir, "stub-state.json");
    const cliPath = path.join(tmpDir, "stub-agent-cli.mjs");

    const founderId = "agent_ffffffffffffffffffffffffffffffff";
    const targetId = "agent_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const sessionId = "session_11111111111111111111111111111111";
    const fenceSha = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const otherFenceSha = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
    const opMissingClock = "agent_operation_missing_clock_01";
    const opFreshExpiring = "agent_operation_fresh_expiring_01";
    const opFreshNoFence = "agent_operation_fresh_no_fence_01";
    const opFreshMismatchedFence = "agent_operation_fresh_mismatched_01";
    const opFreshReplacement = "agent_operation_fresh_replacement_01";
    const opFreshStillValid = "agent_operation_fresh_valid_01";

    const futureBase = Math.floor(Date.now() / 1000) + 7200;
    const nowSec = Math.floor(Date.now() / 1000);

    const timeoutBeforeAcceptOpId = "ui_repair_timeout_before_accept_01";
    const timeoutAfterAcceptOpId = "ui_repair_timeout_after_accept_01";

    fs.writeFileSync(
      statePath,
      JSON.stringify({
        expireFirstOp: false,
        timedOutBeforeAcceptOnce: false,
        timedOutAfterAcceptOnce: false,
        acceptedOps: {},
        createdRepairCount: 0,
      }),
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
  const makeFreshDiag = (diagId, opts = {}) => ({
    version: 1,
    id: diagId,
    revision: 3,
    kind: "diagnostics",
    requester_id: ${JSON.stringify(founderId)},
    target_id: ${JSON.stringify(targetId)},
    state: opts.expired ? "expired" : "refreshed",
    reason: opts.reason || "Fresh server clock fixture",
    created_at: opts.createdAt ?? ${nowSec - 10},
    expires_at: opts.expiresAt ?? ${nowSec + 890},
    started_at: (opts.createdAt ?? ${nowSec - 10}) + 1,
    finished_at: (opts.createdAt ?? ${nowSec - 10}) + 2,
    ...(opts.omitServerObservedAt
      ? {}
      : { server_observed_at: opts.expired ? ${nowSec + 900} : ${nowSec} }),
    result: {
      code: opts.expired ? "operation-expired" : "observations-collected",
      captured_at: (opts.createdAt ?? ${nowSec - 10}) + 2,
      mode_at_check: "manual",
      automation_may_resume: false,
      observation: {
        observed_at: (opts.createdAt ?? ${nowSec - 10}) + 2,
        work_slot: "free",
        session_fence: opts.fence === undefined
          ? {
              session_id: ${JSON.stringify(sessionId)},
              fingerprint: ${JSON.stringify(fenceSha)},
              cleanup_proven: true,
              session_state: "closed",
              recovery_state: "recoverable",
            }
          : opts.fence,
      },
    },
  });

  if (id === ${JSON.stringify(opMissingClock)}) {
    writeOut({
      ok: true,
      data: makeFreshDiag(id, {
        createdAt: ${futureBase},
        expiresAt: ${futureBase + 900},
        omitServerObservedAt: true,
        reason: "Missing server_observed_at fixture",
      }),
      warnings: [],
    });
  }
  if (id === ${JSON.stringify(opFreshExpiring)}) {
    writeOut({ ok: true, data: makeFreshDiag(id, { expired: st.expireFirstOp }), warnings: [] });
  }
  if (id === ${JSON.stringify(opFreshNoFence)}) {
    writeOut({ ok: true, data: makeFreshDiag(id, { fence: null }), warnings: [] });
  }
  if (id === ${JSON.stringify(opFreshMismatchedFence)}) {
    writeOut({
      ok: true,
      data: makeFreshDiag(id, {
        fence: {
          session_id: ${JSON.stringify(sessionId)},
          fingerprint: ${JSON.stringify(otherFenceSha)},
          cleanup_proven: true,
          session_state: "closed",
          recovery_state: "recoverable",
        },
      }),
      warnings: [],
    });
  }
  if (id === ${JSON.stringify(opFreshReplacement)} || id === ${JSON.stringify(opFreshStillValid)}) {
    writeOut({ ok: true, data: makeFreshDiag(id), warnings: [] });
  }
}
if (stripped[0] === "agent" && stripped[1] === "repair") {
  const stdinText = fs.readFileSync(0, "utf8");
  const parsedBody = JSON.parse(stdinText);
  fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ opId, target: stripped[2], body: parsedBody }) + "\\n");
  const st = JSON.parse(fs.readFileSync(${JSON.stringify(statePath)}, "utf8"));

  // Scenario 1: Timeout BEFORE acceptance on Foundation (never written to acceptedOps), then diag expires
  if (opId === ${JSON.stringify(timeoutBeforeAcceptOpId)} && !st.timedOutBeforeAcceptOnce) {
    st.timedOutBeforeAcceptOnce = true;
    st.expireFirstOp = true;
    fs.writeFileSync(${JSON.stringify(statePath)}, JSON.stringify(st), "utf8");
    writeOut({
      ok: false,
      error: {
        code: "unavailable",
        message: "CLI command timed out before Foundation acceptance. Preserve any operation proposal for reconciliation.",
        retryable: true,
      },
    }, 1);
  }

  // Idempotent replay when Foundation already accepted this opId
  if (st.acceptedOps[opId]) {
    writeOut({
      ok: true,
      operation_id: opId,
      data: st.acceptedOps[opId],
      warnings: ["Replayed accepted operation"],
    });
  }

  // Otherwise Foundation creates a new session-recovery operation
  st.createdRepairCount += 1;
  const createdOp = {
    version: 1,
    id: "agent_operation_repair_created_" + st.createdRepairCount,
    revision: 1,
    kind: "session-recovery",
    requester_id: ${JSON.stringify(founderId)},
    target_id: stripped[2],
    state: "queued",
    session_id: parsedBody.session_id,
    expected_fence: parsedBody.expected_fence,
    reason: parsedBody.reason,
    created_at: ${nowSec},
    expires_at: ${nowSec + 900},
    server_observed_at: ${nowSec},
  };
  st.acceptedOps[opId] = createdOp;

  // Scenario 2: Timeout AFTER acceptance on Foundation (written to acceptedOps, response lost)
  if (opId === ${JSON.stringify(timeoutAfterAcceptOpId)} && !st.timedOutAfterAcceptOnce) {
    st.timedOutAfterAcceptOnce = true;
    fs.writeFileSync(${JSON.stringify(statePath)}, JSON.stringify(st), "utf8");
    writeOut({
      ok: false,
      error: {
        code: "unavailable",
        message: "CLI command timed out after dispatch. Preserve any operation proposal for reconciliation.",
        retryable: true,
      },
    }, 1);
  }

  fs.writeFileSync(${JSON.stringify(statePath)}, JSON.stringify(st), "utf8");
  writeOut({
    ok: true,
    operation_id: opId,
    data: createdOp,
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
      const localGet = async <T>(p: string) => {
        const res = await fetch(`${bound.url}${p}`);
        return { status: res.status, data: (await res.json()) as T };
      };
      const readRepairCalls = () =>
        fs.existsSync(logPath)
          ? fs
              .readFileSync(logPath, "utf8")
              .trim()
              .split("\n")
              .filter(Boolean)
              .map((line) => JSON.parse(line) as { opId: string })
          : [];
      const readStubState = () =>
        JSON.parse(fs.readFileSync(statePath, "utf8")) as {
          createdRepairCount: number;
          acceptedOps: Record<string, unknown>;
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
      expect(readRepairCalls()).toHaveLength(0);

      // 2. Timeout BEFORE Foundation acceptance records an uncertain proposal and expires opFreshExpiring
      const repairMutation = {
        kind: "sessionRepair",
        target: targetId,
        inspectionID: opFreshExpiring,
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
        operationId: timeoutBeforeAcceptOpId,
      });
      expect(timedOutRes.status).toBe(400);
      expect(timedOutRes.data.ok).toBe(false);
      expect(timedOutRes.data.error.code).toBe("unavailable");
      expect(timedOutRes.data.proposal.id).toBe(timeoutBeforeAcceptOpId);
      expect(timedOutRes.data.proposal.state).toBe("uncertain");
      expect(timedOutRes.data.snapshot.unresolvedCount).toBe(1);
      expect(readRepairCalls().map((c) => c.opId)).toEqual([timeoutBeforeAcceptOpId]);
      expect(readStubState().createdRepairCount).toBe(0);

      // 3. Reconciling after opFreshExpiring expired MUST NOT redispatch agent repair
      //    and MUST preserve original operation ID and uncertain state without claiming no cleanup occurred.
      const expiredReplayRes = await localPost<{
        ok: boolean;
        error: { code: string; message: string };
        proposal: { id: string; state: string };
        snapshot: { unresolvedCount: number };
      }>("/api/mutate", {
        mutation: repairMutation,
        operationId: timeoutBeforeAcceptOpId,
      });
      expect(expiredReplayRes.status).toBe(400);
      expect(expiredReplayRes.data.ok).toBe(false);
      expect(expiredReplayRes.data.error.code).toBe("prerequisite");
      expect(expiredReplayRes.data.error.message).toMatch(/Reconciliation redispatch blocked/i);
      expect(expiredReplayRes.data.error.message).toMatch(/expired/i);
      expect(expiredReplayRes.data.error.message).toContain(timeoutBeforeAcceptOpId);
      expect(expiredReplayRes.data.error.message).toMatch(/remains uncertain/i);
      expect(expiredReplayRes.data.error.message).not.toMatch(/no (?:session )?fence cleanup|no cleanup occurred/i);
      expect(expiredReplayRes.data.proposal.id).toBe(timeoutBeforeAcceptOpId);
      expect(expiredReplayRes.data.proposal.state).toBe("uncertain");
      expect(expiredReplayRes.data.snapshot.unresolvedCount).toBe(1);
      // Zero additional agent repair calls — Foundation still has 0 created repairs!
      expect(readRepairCalls().map((c) => c.opId)).toEqual([timeoutBeforeAcceptOpId]);
      expect(readStubState().createdRepairCount).toBe(0);

      // 4. Reconciling with no-fence, mismatched-fence, missing-clock diagnostics or altered reason
      //    also blocks without sending repair and preserves the uncertain proposal.
      for (const badCheck of [
        { inspectionID: opFreshNoFence, code: "prerequisite" },
        { inspectionID: opFreshMismatchedFence, code: "invalid" },
        { inspectionID: opMissingClock, code: "invalid" },
      ]) {
        const res = await localPost<{
          ok: boolean;
          error: { code: string };
          proposal: { id: string; state: string };
        }>("/api/mutate", {
          mutation: { ...repairMutation, inspectionID: badCheck.inspectionID },
          operationId: timeoutBeforeAcceptOpId,
        });
        expect(res.status).toBe(400);
        expect(res.data.error.code).toBe(badCheck.code);
        expect(res.data.proposal.id).toBe(timeoutBeforeAcceptOpId);
        expect(res.data.proposal.state).toBe("uncertain");
      }

      const alteredReasonRes = await localPost<{
        ok: boolean;
        error: { code: string };
        proposal: { id: string; state: string };
      }>("/api/mutate", {
        mutation: {
          ...repairMutation,
          inspectionID: opFreshReplacement,
          body: { ...repairMutation.body, reason: "Changed reason" },
        },
        operationId: timeoutBeforeAcceptOpId,
      });
      expect(alteredReasonRes.status).toBe(400);
      expect(alteredReasonRes.data.error.code).toBe("conflict");
      expect(alteredReasonRes.data.proposal.id).toBe(timeoutBeforeAcceptOpId);
      expect(alteredReasonRes.data.proposal.state).toBe("uncertain");

      // Confirm stored proposal list still preserves original ID and uncertain state, and 0 new repair calls ran
      const proposalsRes = await localGet<{
        ok: boolean;
        items: Array<{ id: string; state: string }>;
      }>("/api/proposals");
      expect(proposalsRes.data.items).toContainEqual(
        expect.objectContaining({ id: timeoutBeforeAcceptOpId, state: "uncertain" }),
      );
      expect(readRepairCalls().map((c) => c.opId)).toEqual([timeoutBeforeAcceptOpId]);
      expect(readStubState().createdRepairCount).toBe(0);

      // 5. Once a fresh matching diagnostic (opFreshReplacement) is verified, reconciling with the
      //    exact preserved operationId dispatches safely backed by fresh evidence.
      const freshReconcileRes = await localPost<{
        ok: boolean;
        proposal: { id: string; state: string };
        response: { data: { id: string; state: string } };
        snapshot: { unresolvedCount: number };
      }>("/api/mutate", {
        mutation: { ...repairMutation, inspectionID: opFreshReplacement },
        operationId: timeoutBeforeAcceptOpId,
      });
      expect(freshReconcileRes.status).toBe(200);
      expect(freshReconcileRes.data.ok).toBe(true);
      expect(freshReconcileRes.data.proposal.id).toBe(timeoutBeforeAcceptOpId);
      expect(freshReconcileRes.data.proposal.state).toBe("accepted");
      expect(freshReconcileRes.data.response.data.id).toBe("agent_operation_repair_created_1");
      expect(freshReconcileRes.data.snapshot.unresolvedCount).toBe(0);
      expect(readRepairCalls().map((c) => c.opId)).toEqual([
        timeoutBeforeAcceptOpId,
        timeoutBeforeAcceptOpId,
      ]);
      expect(readStubState().createdRepairCount).toBe(1);

      // 6. Timeout AFTER Foundation acceptance while diagnostics are still fresh reconciles
      //    idempotently via exact operationId replay without creating a duplicate repair.
      const stillFreshMutation = {
        ...repairMutation,
        inspectionID: opFreshStillValid,
        body: { ...repairMutation.body, reason: "Recover inert fence (timeout after accept)" },
      };
      const timedOutAfterAccept = await localPost<{
        ok: boolean;
        error: { code: string };
        proposal: { id: string; state: string };
      }>("/api/mutate", {
        mutation: stillFreshMutation,
        operationId: timeoutAfterAcceptOpId,
      });
      expect(timedOutAfterAccept.status).toBe(400);
      expect(timedOutAfterAccept.data.error.code).toBe("unavailable");
      expect(timedOutAfterAccept.data.proposal.id).toBe(timeoutAfterAcceptOpId);
      expect(timedOutAfterAccept.data.proposal.state).toBe("uncertain");
      expect(readStubState().createdRepairCount).toBe(2);

      const replayedAfterAccept = await localPost<{
        ok: boolean;
        proposal: { id: string; state: string };
        response: { data: { id: string }; warnings: string[] };
        snapshot: { unresolvedCount: number };
      }>("/api/mutate", {
        mutation: stillFreshMutation,
        operationId: timeoutAfterAcceptOpId,
      });
      expect(replayedAfterAccept.status).toBe(200);
      expect(replayedAfterAccept.data.proposal.id).toBe(timeoutAfterAcceptOpId);
      expect(replayedAfterAccept.data.proposal.state).toBe("accepted");
      expect(replayedAfterAccept.data.response.data.id).toBe("agent_operation_repair_created_2");
      expect(replayedAfterAccept.data.snapshot.unresolvedCount).toBe(0);
      // Foundation replayed accepted op #2 rather than creating a #3!
      expect(readStubState().createdRepairCount).toBe(2);
    } finally {
      await localServer.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);
});
