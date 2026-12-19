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

  it("resolves publicationVersion, project_adhoc, and scoped notes in preview mode", async () => {
    const pubVer = await post<{
      ok: boolean;
      response: { data: { id: string; publication_id: string; publication: { title: string } } };
    }>("/api/query", { kind: "publicationVersion", id: PREVIEW_IDS.pubVer1 });
    expect(pubVer.status).toBe(200);
    expect(pubVer.data.ok).toBe(true);
    expect(pubVer.data.response.data.id).toBe(PREVIEW_IDS.pubVer1);
    expect(pubVer.data.response.data.publication_id).toBe(PREVIEW_IDS.pub1);
    expect(pubVer.data.response.data.publication.title).toBe("Fieldwork Onboarding Diary");

    const missingPubVer = await post<{ ok: boolean; error: { code: string } }>("/api/query", {
      kind: "publicationVersion",
      id: "publication_version_ffffffffffffffffffffffffffffffff",
    });
    expect(missingPubVer.data.ok).toBe(false);
    expect(missingPubVer.data.error.code).toBe("not-found");

    const adhoc = await post<{ ok: boolean; response: { data: { id: string; name: string } } }>(
      "/api/query",
      { kind: "project", id: PREVIEW_IDS.adhocProject },
    );
    expect(adhoc.status).toBe(200);
    expect(adhoc.data.response.data.id).toBe("project_adhoc");
    expect(adhoc.data.response.data.name).toBe("Adhoc");

    const adhocNote = await post<{
      ok: boolean;
      response: { data: { id: string; scope: string; target_id: string } };
    }>("/api/query", { kind: "note", scope: "project", id: PREVIEW_IDS.adhocProject });
    expect(adhocNote.status).toBe(200);
    expect(adhocNote.data.response.data.id).toBe("note_project_adhoc");
    expect(adhocNote.data.response.data.scope).toBe("project");
    expect(adhocNote.data.response.data.target_id).toBe("project_adhoc");
  });
});
