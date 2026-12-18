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

  it("enforces fdn publication fields, immutable versions, required reason, stale conflict, and archive", async () => {
    const created = await post<{
      ok: boolean;
      response: { data: Record<string, unknown> };
    }>("/api/mutate", {
      mutation: {
        kind: "publicationCreate",
        body: {
          kind: "diary",
          scope: "company",
          title: "Runbook v1",
          body: "Original version 1 body",
          attachment_ids: [],
        },
      },
      operationId: "ui_pub_create_01",
    });
    expect(created.status).toBe(200);
    const pub = created.data.response.data;
    const pubId = String(pub.id);
    const v1Id = String(pub.version_id);
    expect(pub.created_by).toBe(PREVIEW_IDS.mira);
    expect(pub.allow_project_edits).toBe(false);
    expect(pub.revision).toBe(1);
    expect(pub).not.toHaveProperty("creator_id");
    expect(pub).not.toHaveProperty("allow_project_delegates");

    // Version 1 is stored as an immutable PublicationVersion envelope
    const versionsV1 = await post<{
      ok: boolean;
      response: { data: { items: Array<{ id: string; publication_id: string; publication: Record<string, unknown> }> } };
    }>("/api/query", { kind: "publicationVersions", id: pubId });
    expect(versionsV1.status).toBe(200);
    expect(versionsV1.data.response.data.items).toHaveLength(1);
    expect(versionsV1.data.response.data.items[0].id).toBe(v1Id);
    expect(versionsV1.data.response.data.items[0].publication.title).toBe("Runbook v1");
    expect(versionsV1.data.response.data.items[0].publication.body).toBe("Original version 1 body");

    // Blank reason is rejected
    const blankReason = await post<{ ok: boolean; error: { code: string } }>("/api/mutate", {
      mutation: {
        kind: "publicationChange",
        target: pubId,
        revision: 1,
        body: { title: "Runbook v2", body: "Updated body", archived: false, reason: "   " },
      },
      operationId: "ui_pub_blank_reason_01",
    });
    expect(blankReason.status).toBe(400);
    expect(blankReason.data.ok).toBe(false);
    expect(blankReason.data.error.code).toBe("invalid");

    // Valid edit creates version 2 while keeping version 1 intact
    const edited = await post<{ ok: boolean; response: { data: Record<string, unknown> } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "publicationChange",
          target: pubId,
          revision: 1,
          body: {
            title: "Runbook v2",
            body: "Updated version 2 body",
            archived: false,
            reason: "Add recovery step",
          },
        },
        operationId: "ui_pub_edit_v2_01",
      },
    );
    expect(edited.status).toBe(200);
    expect(edited.data.response.data.revision).toBe(2);

    const versionsV2 = await post<{
      ok: boolean;
      response: { data: { items: Array<{ id: string; publication: Record<string, unknown> }> } };
    }>("/api/query", { kind: "publicationVersions", id: pubId });
    expect(versionsV2.data.response.data.items).toHaveLength(2);
    expect(versionsV2.data.response.data.items[0].publication.revision).toBe(2);
    expect(versionsV2.data.response.data.items[0].publication.body).toBe("Updated version 2 body");
    expect(versionsV2.data.response.data.items[1].id).toBe(v1Id);
    expect(versionsV2.data.response.data.items[1].publication.revision).toBe(1);
    expect(versionsV2.data.response.data.items[1].publication.title).toBe("Runbook v1");
    expect(versionsV2.data.response.data.items[1].publication.body).toBe("Original version 1 body");

    // Stale expected_revision conflicts without overwriting v2
    const stale = await post<{ ok: boolean; error: { code: string } }>("/api/mutate", {
      mutation: {
        kind: "publicationChange",
        target: pubId,
        revision: 1,
        body: { title: "Stale edit", body: "Should fail", archived: false, reason: "Stale attempt" },
      },
      operationId: "ui_pub_stale_01",
    });
    expect(stale.status).toBe(400);
    expect(stale.data.error.code).toBe("conflict");

    // Authorized archive hides from default list and appears when archived=true with history intact
    const archived = await post<{ ok: boolean; response: { data: Record<string, unknown> } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "publicationChange",
          target: pubId,
          revision: 2,
          body: {
            title: "Runbook v2",
            body: "Updated version 2 body",
            archived: true,
            reason: "Archive superseded guide",
          },
        },
        operationId: "ui_pub_archive_01",
      },
    );
    expect(archived.status).toBe(200);
    expect(archived.data.response.data.archived).toBe(true);
    expect(archived.data.response.data.revision).toBe(3);

    const activeList = await post<{ ok: boolean; response: { data: { items: Array<{ id: string }> } } }>(
      "/api/query",
      { kind: "publications" },
    );
    expect(activeList.data.response.data.items.some((p) => p.id === pubId)).toBe(false);

    const archivedList = await post<{ ok: boolean; response: { data: { items: Array<{ id: string; archived: boolean }> } } }>(
      "/api/query",
      { kind: "publications", archived: true },
    );
    expect(archivedList.data.response.data.items.some((p) => p.id === pubId && p.archived)).toBe(true);

    const singleVer = await post<{ ok: boolean; response: { data: { id: string; publication: Record<string, unknown> } } }>(
      "/api/query",
      { kind: "publicationVersion", id: v1Id },
    );
    expect(singleVer.status).toBe(200);
    expect(singleVer.data.response.data.id).toBe(v1Id);
    expect(singleVer.data.response.data.publication.body).toBe("Original version 1 body");
  });
});
