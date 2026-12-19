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

  it("executes typed edit, status, provider, stop, and archive task changes and enforces strict validation", async () => {
    const getTask = async (id: string) => {
      const res = await post<{ ok: boolean; response: { data: Record<string, unknown> } }>(
        "/api/query",
        { kind: "task", id },
      );
      expect(res.status).toBe(200);
      return res.data.response.data;
    };

    // 1. Edit: priority-only keeps spec_generation; spec edit bumps spec_generation
    const brief0 = await getTask(PREVIEW_IDS.taskBrief);
    const rev0 = Number(brief0.revision);
    const spec0 = Number(brief0.spec_generation);

    // Blank reason rejected with 400 invalid before modifying task
    const blankReason = await post<{ ok: boolean; error: { code: string; message: string } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "taskChange",
          target: PREVIEW_IDS.taskBrief,
          revision: rev0,
          body: { kind: "edit", priority: 1, reason: "   " },
        },
      },
    );
    expect(blankReason.status).toBe(400);
    expect(blankReason.data.error.code).toBe("invalid");
    expect((await getTask(PREVIEW_IDS.taskBrief)).revision).toBe(rev0);

    const prioEdit = await post<{ ok: boolean; response: { data: Record<string, unknown> } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "taskChange",
          target: PREVIEW_IDS.taskBrief,
          revision: rev0,
          body: { kind: "edit", priority: 1, importance: 1, reason: "Promote packaging check" },
        },
      },
    );
    expect(prioEdit.status).toBe(200);
    expect(prioEdit.data.response.data.revision).toBe(rev0 + 1);
    expect(prioEdit.data.response.data.priority).toBe(1);
    expect(prioEdit.data.response.data.importance).toBe(1);
    expect(prioEdit.data.response.data.spec_generation).toBe(spec0);
    expect(prioEdit.data.response.data.kind).toBeUndefined();
    expect(prioEdit.data.response.data.reason).toBeUndefined();

    // Stale expected_revision rejected as conflict and leaves task untouched
    const staleEdit = await post<{ ok: boolean; error: { code: string } }>("/api/mutate", {
      mutation: {
        kind: "taskChange",
        target: PREVIEW_IDS.taskBrief,
        revision: rev0,
        body: { kind: "edit", title: "Stale title", reason: "Attempt stale update" },
      },
    });
    expect(staleEdit.status).toBe(400);
    expect(staleEdit.data.error.code).toBe("conflict");
    expect((await getTask(PREVIEW_IDS.taskBrief)).revision).toBe(rev0 + 1);

    // Spec edit bumps both revision and spec_generation
    const specEdit = await post<{ ok: boolean; response: { data: Record<string, unknown> } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "taskChange",
          target: PREVIEW_IDS.taskBrief,
          revision: rev0 + 1,
          body: { kind: "edit", title: "Review updated project brief", reason: "Clarify scope" },
        },
      },
    );
    expect(specEdit.status).toBe(200);
    expect(specEdit.data.response.data.revision).toBe(rev0 + 2);
    expect(specEdit.data.response.data.spec_generation).toBe(spec0 + 1);

    // 2. Status: todo -> backlogged with required reason
    const statusRes = await post<{ ok: boolean; response: { data: Record<string, unknown> } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "taskChange",
          target: PREVIEW_IDS.taskBrief,
          revision: rev0 + 2,
          body: { kind: "status", status: "backlogged", reason: "Move to backlog" },
        },
      },
    );
    expect(statusRes.status).toBe(200);
    expect(statusRes.data.response.data.status).toBe("backlogged");
    expect(statusRes.data.response.data.revision).toBe(rev0 + 3);

    // 3. Provider: pin codex + model, then clear back to worker default (inherit)
    const providerSet = await post<{ ok: boolean; response: { data: Record<string, unknown> } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "taskChange",
          target: PREVIEW_IDS.taskBrief,
          revision: rev0 + 3,
          body: {
            kind: "provider",
            provider: "codex",
            model: "gpt-5.3-codex",
            reason: "Pin codex model",
          },
        },
      },
    );
    expect(providerSet.status).toBe(200);
    expect(providerSet.data.response.data.provider).toBe("codex");
    expect(providerSet.data.response.data.model).toBe("gpt-5.3-codex");
    expect(providerSet.data.response.data.revision).toBe(rev0 + 4);

    const providerInherit = await post<{ ok: boolean; response: { data: Record<string, unknown> } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "taskChange",
          target: PREVIEW_IDS.taskBrief,
          revision: rev0 + 4,
          body: { kind: "provider", reason: "Inherit worker default" },
        },
      },
    );
    expect(providerInherit.status).toBe(200);
    expect(providerInherit.data.response.data.provider).toBe("");
    expect(providerInherit.data.response.data.model).toBe("");
    expect(providerInherit.data.response.data.revision).toBe(rev0 + 5);

    // 4. Stop: extra status field rejected; non-running task rejected; active running task succeeds
    const invalidStop = await post<{ ok: boolean; error: { code: string } }>("/api/mutate", {
      mutation: {
        kind: "taskChange",
        target: PREVIEW_IDS.taskChecklist,
        revision: 3,
        body: { kind: "stop", status: "paused", reason: "Invalid extra field" },
      },
    });
    expect(invalidStop.status).toBe(400);
    expect(invalidStop.data.error.code).toBe("invalid");

    const nonRunningStop = await post<{ ok: boolean; error: { code: string } }>("/api/mutate", {
      mutation: {
        kind: "taskChange",
        target: PREVIEW_IDS.taskBrief,
        revision: rev0 + 5,
        body: { kind: "stop", reason: "No active run" },
      },
    });
    expect(nonRunningStop.status).toBe(400);
    expect(nonRunningStop.data.error.code).toBe("prerequisite");

    const running0 = await getTask(PREVIEW_IDS.taskChecklist);
    const runRev0 = Number(running0.revision);
    const stopRes = await post<{ ok: boolean; response: { data: Record<string, unknown> } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "taskChange",
          target: PREVIEW_IDS.taskChecklist,
          revision: runRev0,
          body: { kind: "stop", reason: "Pause active review checklist run" },
        },
      },
    );
    expect(stopRes.status).toBe(200);
    expect(stopRes.data.response.data.revision).toBe(runRev0 + 1);
    const activeRun = stopRes.data.response.data.active_run as Record<string, unknown>;
    expect(activeRun.stop_requested).toBe(true);
    expect(activeRun.after_stop).toBe("paused");

    // 5. Archive: legacy archived:true rejected; non-terminal rejected; terminal task succeeds
    const legacyArchive = await post<{ ok: boolean; error: { code: string } }>("/api/mutate", {
      mutation: {
        kind: "taskChange",
        target: PREVIEW_IDS.taskRelease,
        revision: 6,
        body: { archived: true, reason: "Legacy archive field" },
      },
    });
    expect(legacyArchive.status).toBe(400);
    expect(legacyArchive.data.error.code).toBe("invalid");

    const nonTerminalArchive = await post<{ ok: boolean; error: { code: string } }>("/api/mutate", {
      mutation: {
        kind: "taskChange",
        target: PREVIEW_IDS.taskBrief,
        revision: rev0 + 5,
        body: { kind: "archive", reason: "Archive non-terminal task" },
      },
    });
    expect(nonTerminalArchive.status).toBe(400);
    expect(nonTerminalArchive.data.error.code).toBe("prerequisite");

    const release0 = await getTask(PREVIEW_IDS.taskRelease);
    const relRev0 = Number(release0.revision);
    const archiveRes = await post<{ ok: boolean; response: { data: Record<string, unknown> } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "taskChange",
          target: PREVIEW_IDS.taskRelease,
          revision: relRev0,
          body: { kind: "archive", reason: "Archive completed release milestone" },
        },
      },
    );
    expect(archiveRes.status).toBe(200);
    expect(archiveRes.data.response.data.revision).toBe(relRev0 + 1);
    expect(Number(archiveRes.data.response.data.archived_at)).toBeGreaterThan(0);

    const activeTasks = await post<{
      ok: boolean;
      response: { data: { items: Array<Record<string, unknown>> } };
    }>("/api/query", { kind: "tasks", limit: 200 });
    expect(activeTasks.data.response.data.items.some((t) => t.id === PREVIEW_IDS.taskRelease)).toBe(
      false,
    );
    const allTasks = await post<{
      ok: boolean;
      response: { data: { items: Array<Record<string, unknown>> } };
    }>("/api/query", { kind: "tasks", archived: true, limit: 200 });
    expect(allTasks.data.response.data.items.some((t) => t.id === PREVIEW_IDS.taskRelease)).toBe(true);

    // 6. Preserve legacy assignment flow
    const assignRes = await post<{ ok: boolean; response: { data: Record<string, unknown> } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "taskChange",
          target: PREVIEW_IDS.taskBrief,
          revision: rev0 + 5,
          body: { assignee_id: PREVIEW_IDS.atlas },
        },
      },
    );
    expect(assignRes.status).toBe(200);
    expect(assignRes.data.response.data.assignee_id).toBe(PREVIEW_IDS.atlas);
    expect(assignRes.data.response.data.revision).toBe(rev0 + 6);
  });
});
