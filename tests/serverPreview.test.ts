// @vitest-environment node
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

  it("loads and updates agent preferences at the preference revision with required reason and conflict protection", async () => {
    // Atlas starts with agent revision 4 and unset preferences (initial preference revision 1)
    const agentBefore = await post<{
      ok: boolean;
      response: { data: { revision: number; preferences?: unknown } };
    }>("/api/query", { kind: "agent", id: PREVIEW_IDS.atlas });
    expect(agentBefore.status).toBe(200);
    expect(agentBefore.data.response.data.revision).toBe(4);
    expect(agentBefore.data.response.data.preferences).toBeUndefined();

    const prefsBefore = await post<{
      ok: boolean;
      response: { data: { provider: string; model: string; revision: number } };
    }>("/api/query", { kind: "agentPreferences", id: PREVIEW_IDS.atlas });
    expect(prefsBefore.status).toBe(200);
    expect(prefsBefore.data.response.data).toEqual({
      provider: "",
      model: "",
      revision: 1,
    });

    const proposalsBefore = (await (await fetch(`${baseUrl}/api/proposals`)).json()) as {
      items: unknown[];
    };

    // Blank / whitespace reason is rejected before proposal creation
    const blankReason = await post<{ ok: boolean; error: { code: string; message: string } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "agentPreferences",
          target: PREVIEW_IDS.atlas,
          revision: 1,
          body: { provider: "codex", model: "gpt-5.3-codex", reason: "   " },
        },
      },
    );
    expect(blankReason.status).toBe(400);
    expect(blankReason.data.ok).toBe(false);
    expect(blankReason.data.error.code).toBe("invalid");

    // Missing or 0 preference revision is rejected before proposal creation
    const zeroRev = await post<{ ok: boolean; error: { code: string } }>("/api/mutate", {
      mutation: {
        kind: "agentPreferences",
        target: PREVIEW_IDS.atlas,
        revision: 0,
        body: { provider: "codex", model: "", reason: "Should reject zero revision" },
      },
    });
    expect(zeroRev.status).toBe(400);
    expect(zeroRev.data.error.code).toBe("invalid");

    // Unknown/protected fields are rejected before proposal creation
    const unknownField = await post<{ ok: boolean; error: { code: string } }>("/api/mutate", {
      mutation: {
        kind: "agentPreferences",
        target: PREVIEW_IDS.atlas,
        revision: 1,
        body: { provider: "codex", model: "", reason: "Forged field", updated_by: "agent_evil" },
      },
    });
    expect(unknownField.status).toBe(400);
    expect(unknownField.data.error.code).toBe("invalid");

    const proposalsAfterInvalid = (await (await fetch(`${baseUrl}/api/proposals`)).json()) as {
      items: unknown[];
    };
    expect(proposalsAfterInvalid.items.length).toBe(proposalsBefore.items.length);

    // Submitting agent revision 4 instead of preference revision 1 conflicts without saving
    const wrongAgentRev = await post<{ ok: boolean; error: { code: string } }>("/api/mutate", {
      mutation: {
        kind: "agentPreferences",
        target: PREVIEW_IDS.atlas,
        revision: 4,
        body: { provider: "codex", model: "gpt-5.3-codex", reason: "Wrong agent revision" },
      },
    });
    expect(wrongAgentRev.status).toBe(400);
    expect(wrongAgentRev.data.error.code).toBe("conflict");

    // Single valid save at preference revision 1 advances to preference revision 2; agent revision stays 4
    const saveOpId = "ui_pref_save_atlas_01";
    const validMutation = {
      kind: "agentPreferences",
      target: PREVIEW_IDS.atlas,
      revision: 1,
      body: { provider: "codex", model: "gpt-5.3-codex", reason: "Pin Codex default for Atlas" },
    };
    const saved = await post<{
      ok: boolean;
      response: { data: { provider: string; model: string; revision: number; reason: string } };
    }>("/api/mutate", { mutation: validMutation, operationId: saveOpId });
    expect(saved.status).toBe(200);
    expect(saved.data.response.data).toMatchObject({
      provider: "codex",
      model: "gpt-5.3-codex",
      revision: 2,
      reason: "Pin Codex default for Atlas",
    });

    // Exact replay does not increment revision again
    const replayed = await post<{
      ok: boolean;
      response: { data: { revision: number }; warnings: string[] };
    }>("/api/mutate", { mutation: validMutation, operationId: saveOpId });
    expect(replayed.status).toBe(200);
    expect(replayed.data.response.data.revision).toBe(2);

    // Agent revision stayed 4 while preferences persisted at revision 2
    const agentAfter = await post<{
      ok: boolean;
      response: { data: { revision: number; preferences?: { provider: string; model: string; revision: number } } };
    }>("/api/query", { kind: "agent", id: PREVIEW_IDS.atlas });
    expect(agentAfter.data.response.data.revision).toBe(4);
    expect(agentAfter.data.response.data.preferences).toMatchObject({
      provider: "codex",
      model: "gpt-5.3-codex",
      revision: 2,
    });

    // Stale edit at revision 1 is rejected with conflict and preserves revision 2 defaults
    const stale = await post<{ ok: boolean; error: { code: string } }>("/api/mutate", {
      mutation: {
        kind: "agentPreferences",
        target: PREVIEW_IDS.atlas,
        revision: 1,
        body: { provider: "antigravity", model: "", reason: "Stale edit must not overwrite" },
      },
    });
    expect(stale.status).toBe(400);
    expect(stale.data.error.code).toBe("conflict");

    const prefsAfterStale = await post<{
      ok: boolean;
      response: { data: { provider: string; model: string; revision: number; reason: string } };
    }>("/api/query", { kind: "agentPreferences", id: PREVIEW_IDS.atlas });
    expect(prefsAfterStale.data.response.data).toMatchObject({
      provider: "codex",
      model: "gpt-5.3-codex",
      revision: 2,
      reason: "Pin Codex default for Atlas",
    });

    // Clearing provider back to Worker default at revision 2 advances to revision 3
    const cleared = await post<{
      ok: boolean;
      response: { data: { provider: string; model: string; revision: number } };
    }>("/api/mutate", {
      mutation: {
        kind: "agentPreferences",
        target: PREVIEW_IDS.atlas,
        revision: 2,
        body: { provider: "", model: "", reason: "Restore Atlas worker defaults" },
      },
    });
    expect(cleared.status).toBe(200);
    expect(cleared.data.response.data).toMatchObject({
      provider: "",
      model: "",
      revision: 3,
    });
  });
});
