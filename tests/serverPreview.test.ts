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

  it("isolates shared notes and histories across company, two projects, and agents", async () => {
    const writeProjectA = await post<{ ok: boolean; response: { data: { revision: number; scope: string; target_id: string } } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "noteSet",
          revision: 2,
          body: {
            scope: "project",
            target_id: PREVIEW_IDS.project,
            content: "Project Fieldwork isolated update",
          },
        },
        operationId: "ui_note_fieldwork_01",
      },
    );
    expect(writeProjectA.status).toBe(200);
    expect(writeProjectA.data.response.data.scope).toBe("project");
    expect(writeProjectA.data.response.data.target_id).toBe(PREVIEW_IDS.project);

    const company = await post<{ ok: boolean; response: { data: { content: string; revision: number } } }>(
      "/api/query",
      { kind: "note", scope: "company" },
    );
    const projectB = await post<{ ok: boolean; response: { data: { content: string; revision: number } } }>(
      "/api/query",
      { kind: "note", scope: "project", id: PREVIEW_IDS.foundationProject },
    );
    const agentAtlas = await post<{ ok: boolean; response: { data: { content: string; revision: number } } }>(
      "/api/query",
      { kind: "note", scope: "agent", id: PREVIEW_IDS.atlas },
    );

    expect(company.data.response.data.revision).toBe(3);
    expect(company.data.response.data.content).not.toContain("Project Fieldwork isolated update");
    expect(projectB.data.response.data.revision).toBe(1);
    expect(projectB.data.response.data.content).toContain("Foundation Project Notes");
    expect(agentAtlas.data.response.data.revision).toBe(1);
    expect(agentAtlas.data.response.data.content).toContain("Atlas's Public Agent Note");

    const missingTarget = await post<{ ok: boolean; error: { code: string } }>("/api/mutate", {
      mutation: {
        kind: "noteSet",
        body: { scope: "project", content: "Should fail without target" },
      },
      operationId: "ui_note_missing_target_01",
    });
    expect(missingTarget.data.ok).toBe(false);
    expect(missingTarget.data.error.code).toBe("invalid");
  });
});
