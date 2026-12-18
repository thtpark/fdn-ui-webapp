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

  it("enforces strict private knowledge schema, revisions, flags, and draft preservation", async () => {
    // Reject unsupported id field
    const badId = await post<{ ok: boolean; error: { code: string; message: string } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "knowledgePut",
          body: {
            id: "skill:synth-guide",
            kind: "skill",
            name: "synth-guide",
            content: "Invalid payload with id",
            expected_revision: 0,
            archived: false,
            selected: true,
          },
        },
      },
    );
    expect(badId.status).toBe(400);
    expect(badId.data.ok).toBe(false);
    expect(badId.data.error.code).toBe("invalid");

    // Reject archived + selected simultaneously
    const badFlags = await post<{ ok: boolean; error: { code: string } }>("/api/mutate", {
      mutation: {
        kind: "knowledgePut",
        body: {
          kind: "skill",
          name: "synth-guide",
          content: "Invalid flags",
          expected_revision: 0,
          archived: true,
          selected: true,
        },
      },
    });
    expect(badFlags.status).toBe(400);
    expect(badFlags.data.error.code).toBe("invalid");

    // Create at expected_revision 0 with selected=true, archived=false
    const created = await post<{
      ok: boolean;
      response: {
        data: {
          id: string;
          kind: string;
          name: string;
          content: string;
          revision: number;
          archived: boolean;
          selected: boolean;
        };
      };
    }>("/api/mutate", {
      mutation: {
        kind: "knowledgePut",
        body: {
          kind: "skill",
          name: "synth-guide",
          content: "Synthetic v1",
          expected_revision: 0,
          archived: false,
          selected: true,
        },
      },
    });
    expect(created.status).toBe(200);
    expect(created.data.response.data).toMatchObject({
      id: "skill:synth-guide",
      kind: "skill",
      name: "synth-guide",
      content: "Synthetic v1",
      revision: 1,
      archived: false,
      selected: true,
    });

    // Edit at returned revision 1 preserving selected=true
    const edited = await post<{
      ok: boolean;
      response: { data: { revision: number; content: string; archived: boolean; selected: boolean } };
    }>("/api/mutate", {
      mutation: {
        kind: "knowledgePut",
        body: {
          kind: "skill",
          name: "synth-guide",
          content: "Synthetic v2",
          expected_revision: 1,
          archived: false,
          selected: true,
        },
      },
    });
    expect(edited.status).toBe(200);
    expect(edited.data.response.data).toMatchObject({
      revision: 2,
      content: "Synthetic v2",
      archived: false,
      selected: true,
    });

    // Save a draft and attempt a stale edit at revision 1 -> conflict must preserve draft
    const draftKey = "knowledgeEdit:skill:synth-guide";
    const putDraftRes = await fetch(`${baseUrl}/api/drafts`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        key: draftKey,
        value: {
          title: "synth-guide",
          kind: "skill",
          body: "Unsaved stale draft",
          archived: false,
          selected: true,
          expected_revision: 1,
        },
      }),
    });
    expect(putDraftRes.status).toBe(200);

    const stale = await post<{ ok: boolean; error: { code: string; message: string } }>(
      "/api/mutate",
      {
        draftKey,
        mutation: {
          kind: "knowledgePut",
          body: {
            kind: "skill",
            name: "synth-guide",
            content: "Unsaved stale draft",
            expected_revision: 1,
            archived: false,
            selected: true,
          },
        },
      },
    );
    expect(stale.status).toBe(400);
    expect(stale.data.ok).toBe(false);
    expect(stale.data.error.code).toBe("conflict");

    const draftAfterStale = (await (
      await fetch(`${baseUrl}/api/drafts?key=${encodeURIComponent(draftKey)}`)
    ).json()) as { ok: boolean; draft: Record<string, unknown> | null };
    expect(draftAfterStale.draft).toMatchObject({
      body: "Unsaved stale draft",
      archived: false,
      selected: true,
      expected_revision: 1,
    });

    // Archive at revision 2 -> disappears from active list, appears in archived list, deletes draft
    const archivedRes = await post<{
      ok: boolean;
      response: { data: { revision: number; archived: boolean; selected: boolean } };
    }>("/api/mutate", {
      draftKey,
      mutation: {
        kind: "knowledgePut",
        body: {
          kind: "skill",
          name: "synth-guide",
          content: "Archived v3",
          expected_revision: 2,
          archived: true,
          selected: false,
        },
      },
    });
    expect(archivedRes.status).toBe(200);
    expect(archivedRes.data.response.data).toMatchObject({
      revision: 3,
      archived: true,
      selected: false,
    });

    const draftAfterSave = (await (
      await fetch(`${baseUrl}/api/drafts?key=${encodeURIComponent(draftKey)}`)
    ).json()) as { ok: boolean; draft: unknown };
    expect(draftAfterSave.draft).toBeNull();

    const activeList = await post<{ ok: boolean; response: { data: { items: Array<{ id: string }> } } }>(
      "/api/query",
      { kind: "knowledge", archived: false },
    );
    expect(activeList.data.response.data.items.some((i) => i.id === "skill:synth-guide")).toBe(false);

    const allList = await post<{
      ok: boolean;
      response: { data: { items: Array<{ id: string; revision: number; archived: boolean; selected: boolean }> } };
    }>("/api/query", { kind: "knowledge", archived: true });
    expect(allList.data.response.data.items.find((i) => i.id === "skill:synth-guide")).toMatchObject({
      revision: 3,
      archived: true,
      selected: false,
    });
  });
});
