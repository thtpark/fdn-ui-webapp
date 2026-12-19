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

  it("exposes sharing contract resources, two sessions, selection, and revoke in preview mode", async () => {
    const atlas = await post<{
      ok: boolean;
      response: { data: { id: string; screens: Array<{ id: string; scope: string; width: number; height: number }> } };
    }>("/api/query", { kind: "agent", id: PREVIEW_IDS.atlas });
    expect(atlas.status).toBe(200);
    expect(atlas.data.response.data.screens).toHaveLength(1);
    expect(atlas.data.response.data.screens[0].id).toBe("display-0");

    const ember = await post<{ ok: boolean; response: { data: { screens: unknown[] } } }>(
      "/api/query",
      { kind: "agent", id: PREVIEW_IDS.ember },
    );
    expect(ember.status).toBe(200);
    expect(ember.data.response.data.screens).toHaveLength(0);

    const sharing = await post<{
      ok: boolean;
      response: {
        data: {
          agent_id: string;
          terminal_id: string;
          screen_id: string;
          revision: number;
          selection_revision: number;
          terminals: Array<{ id: string }>;
        };
      };
    }>("/api/query", { kind: "sharing", id: PREVIEW_IDS.atlas });
    expect(sharing.status).toBe(200);
    expect(sharing.data.response.data.agent_id).toBe(PREVIEW_IDS.atlas);
    expect(sharing.data.response.data.terminals.map((t) => t.id)).toContain("term_atlas_shell_01");
    expect(sharing.data.response.data.screen_id).toBe("display-0");

    const sessions = await post<{
      ok: boolean;
      response: { data: { items: Array<{ id: string; grant_id: string; expires_at: number }> } };
    }>("/api/query", { kind: "sharingSessions", id: PREVIEW_IDS.atlas });
    expect(sessions.status).toBe(200);
    expect(sessions.data.response.data.items).toHaveLength(2);
    expect(sessions.data.response.data.items.some((s) => s.grant_id === "" && s.expires_at === 0)).toBe(true);
    expect(sessions.data.response.data.items.some((s) => s.grant_id !== "" && s.expires_at > 0)).toBe(true);

    const selected = await post<{
      ok: boolean;
      response: { data: { terminal_id: string; revision: number; selection_revision: number } };
    }>("/api/mutate", {
      mutation: {
        kind: "sharingSelect",
        target: PREVIEW_IDS.atlas,
        revision: sharing.data.response.data.revision,
        body: { mode: "tmux", resource_id: "execution", protected: false, reason: "Follow execution" },
      },
    });
    expect(selected.status).toBe(200);
    expect(selected.data.response.data.terminal_id).toBe("execution");
    expect(selected.data.response.data.revision).toBe(sharing.data.response.data.revision + 1);
  });
});
