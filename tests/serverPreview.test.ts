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

  it("binds a local workspace without project association and leaves existing tasks untouched", async () => {
    const tasksBefore = await post<{
      ok: boolean;
      response: { data: { items: Array<Record<string, unknown>> } };
    }>("/api/query", { kind: "tasks", limit: 200 });
    expect(tasksBefore.status).toBe(200);
    const snapshotBefore = tasksBefore.data.response.data.items.map((t) => ({
      id: t.id,
      project_id: t.project_id,
      workspace: t.workspace,
      workspace_ref: t.workspace_ref,
    }));

    const bindPath = "/home/mira/workspace/isolated-local";
    const bindRes = await post<{
      ok: boolean;
      response: { data: Record<string, unknown> };
    }>("/api/mutate", {
      mutation: {
        kind: "workspaceBind",
        body: { path: bindPath, allow_tools: true },
      },
      operationId: "ui_test_workspace_bind_01",
    });
    expect(bindRes.status).toBe(200);
    expect(bindRes.data.ok).toBe(true);
    expect(bindRes.data.response.data.path).toBe(bindPath);
    expect(bindRes.data.response.data.allow_tools).toBe(true);
    expect(bindRes.data.response.data.enabled).toBe(true);
    expect(bindRes.data.response.data).not.toHaveProperty("project_id");

    const wsList = await post<{
      ok: boolean;
      response: { data: { items: Array<Record<string, unknown>> } };
    }>("/api/query", { kind: "workspaces" });
    expect(wsList.status).toBe(200);
    const bound = wsList.data.response.data.items.find((w) => w.path === bindPath);
    expect(bound).toBeDefined();
    expect(bound).not.toHaveProperty("project_id");
    expect(bound?.allow_tools).toBe(true);

    const tasksAfter = await post<{
      ok: boolean;
      response: { data: { items: Array<Record<string, unknown>> } };
    }>("/api/query", { kind: "tasks", limit: 200 });
    expect(tasksAfter.status).toBe(200);
    const snapshotAfter = tasksAfter.data.response.data.items.map((t) => ({
      id: t.id,
      project_id: t.project_id,
      workspace: t.workspace,
      workspace_ref: t.workspace_ref,
    }));
    expect(snapshotAfter).toEqual(snapshotBefore);

    const invalidRelative = await post<{ ok: boolean; error: { code: string } }>("/api/mutate", {
      mutation: {
        kind: "workspaceBind",
        body: { path: "relative/workspace", allow_tools: true },
      },
      operationId: "ui_test_workspace_bind_invalid",
    });
    expect(invalidRelative.data.ok).toBe(false);
    expect(invalidRelative.data.error.code).toBe("invalid");

    const missingToolsPerm = await post<{ ok: boolean; error: { code: string } }>("/api/mutate", {
      mutation: {
        kind: "workspaceBind",
        body: { path: "/home/mira/workspace/no-tools", allow_tools: false },
      },
      operationId: "ui_test_workspace_bind_no_tools",
    });
    expect(missingToolsPerm.data.ok).toBe(false);
    expect(missingToolsPerm.data.error.code).toBe("prerequisite");
  });
});
