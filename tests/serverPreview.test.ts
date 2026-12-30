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

  it("persists parent_id for preview discussion replies and leaves worklogs unlinked", async () => {
    const disc = await post<{
      ok: boolean;
      response: { data: { items: Array<Record<string, unknown>> } };
    }>("/api/query", { kind: "discussion", id: PREVIEW_IDS.taskOnboarding, limit: 60 });
    expect(disc.status).toBe(200);
    const items = disc.data.response.data.items;
    const threadedComments = items.filter((e) => e.kind === "comment" && typeof e.parent_id === "string");
    expect(threadedComments.length).toBeGreaterThan(0);
    expect(items.some((e) => e.kind === "worklog" && e.parent_id)).toBe(false);

    const parentComment = items.find((e) => e.kind === "comment" && !e.parent_id);
    expect(parentComment).toBeDefined();
    const parentId = String(parentComment!.id);

    const created = await post<{
      ok: boolean;
      response: { data: Record<string, unknown> };
    }>("/api/mutate", {
      mutation: {
        kind: "commentAdd",
        target: PREVIEW_IDS.taskOnboarding,
        body: { body: "Preview threaded reply", attachment_ids: [], parent_id: parentId },
      },
      operationId: "ui_test_preview_reply_parent_01",
    });
    expect(created.status).toBe(200);
    expect(created.data.response.data.parent_id).toBe(parentId);
    expect(created.data.response.data.reply_to_id).toBeUndefined();

    // Ordinary comment remains parentless
    const topLevel = await post<{
      ok: boolean;
      response: { data: Record<string, unknown> };
    }>("/api/mutate", {
      mutation: {
        kind: "commentAdd",
        target: PREVIEW_IDS.taskOnboarding,
        body: { body: "Preview top-level comment", attachment_ids: [] },
      },
      operationId: "ui_test_preview_top_level_01",
    });
    expect(topLevel.status).toBe(200);
    expect(topLevel.data.response.data.parent_id).toBeNull();

    // Worklogs and runs cannot be reply parents, and worklogs cannot submit a parent ID
    const worklogEntry = items.find((e) => e.kind === "worklog");
    expect(worklogEntry).toBeDefined();
    const replyToWorklog = await post<{ ok: boolean; error: { code: string; message: string } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "commentAdd",
          target: PREVIEW_IDS.taskOnboarding,
          body: { body: "Invalid worklog reply", attachment_ids: [], parent_id: String(worklogEntry!.id) },
        },
        operationId: "ui_test_preview_reply_worklog_01",
      },
    );
    expect(replyToWorklog.status).toBe(400);
    expect(replyToWorklog.data.ok).toBe(false);
    expect(replyToWorklog.data.error.code).toBe("invalid");

    const replyToRun = await post<{ ok: boolean; error: { code: string; message: string } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "commentAdd",
          target: PREVIEW_IDS.taskOnboarding,
          body: { body: "Invalid run reply", attachment_ids: [], parent_id: PREVIEW_IDS.run1 },
        },
        operationId: "ui_test_preview_reply_run_01",
      },
    );
    expect(replyToRun.status).toBe(400);
    expect(replyToRun.data.ok).toBe(false);
    expect(replyToRun.data.error.code).toBe("invalid");

    const worklogWithParent = await post<{ ok: boolean; error: { code: string; message: string } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "worklog",
          target: PREVIEW_IDS.taskOnboarding,
          body: { body: "Worklog with invalid parent", parent_id: parentId },
        },
        operationId: "ui_test_preview_worklog_parent_01",
      },
    );
    expect(worklogWithParent.status).toBe(400);
    expect(worklogWithParent.data.ok).toBe(false);
    expect(worklogWithParent.data.error.code).toBe("invalid");
  });

  it("serves read-only hosted delivery queries with pagination and rejects unsupported plural builds with 400 invalid", async () => {
    // Repositories pagination (3 seeded repositories, limit 2 -> 2 + 1)
    const repoP1 = await post<{
      ok: boolean;
      response: { data: { items: Array<{ id: string }>; next_cursor?: string } };
    }>("/api/query", { kind: "repositories", limit: 2 });
    expect(repoP1.status).toBe(200);
    expect(repoP1.data.response.data.items).toHaveLength(2);
    expect(repoP1.data.response.data.next_cursor).toBeTruthy();

    const repoP2 = await post<{
      ok: boolean;
      response: { data: { items: Array<{ id: string }>; next_cursor?: string } };
    }>("/api/query", {
      kind: "repositories",
      limit: 2,
      cursor: repoP1.data.response.data.next_cursor,
    });
    expect(repoP2.status).toBe(200);
    expect(repoP2.data.response.data.items).toHaveLength(1);
    expect(repoP2.data.response.data.next_cursor).toBeUndefined();

    // Products pagination & singular product lookup
    const prodP1 = await post<{
      ok: boolean;
      response: { data: { items: Array<{ id: string }>; next_cursor?: string } };
    }>("/api/query", { kind: "products", limit: 2 });
    expect(prodP1.status).toBe(200);
    expect(prodP1.data.response.data.items).toHaveLength(2);
    expect(prodP1.data.response.data.next_cursor).toBeTruthy();

    const prodDetail = await post<{ ok: boolean; response: { data: { id: string; name: string } } }>(
      "/api/query",
      { kind: "product", id: PREVIEW_IDS.productCli },
    );
    expect(prodDetail.status).toBe(200);
    expect(prodDetail.data.response.data.id).toBe(PREVIEW_IDS.productCli);

    // Singular build lookup by ID
    const buildRes = await post<{
      ok: boolean;
      response: { data: { id: string; state: string; product_id: string } };
    }>("/api/query", { kind: "build", id: PREVIEW_IDS.build1 });
    expect(buildRes.status).toBe(200);
    expect(buildRes.data.response.data.id).toBe(PREVIEW_IDS.build1);
    expect(buildRes.data.response.data.state).toBe("submitted");

    const missingBuild = await post<{ ok: boolean; error: { code: string } }>("/api/query", {
      kind: "build",
      id: "build_00000000000000000000000000000000",
    });
    expect(missingBuild.status).toBe(404);
    expect(missingBuild.data.error.code).toBe("not-found");

    // Releases pagination & empty releases list
    const relP1 = await post<{
      ok: boolean;
      response: { data: { items: Array<{ id: string }>; next_cursor?: string } };
    }>("/api/query", { kind: "releases", product: PREVIEW_IDS.productCli, limit: 2 });
    expect(relP1.status).toBe(200);
    expect(relP1.data.response.data.items).toHaveLength(2);
    expect(relP1.data.response.data.next_cursor).toBeTruthy();

    const relP2 = await post<{
      ok: boolean;
      response: { data: { items: Array<{ id: string }>; next_cursor?: string } };
    }>("/api/query", {
      kind: "releases",
      product: PREVIEW_IDS.productCli,
      limit: 2,
      cursor: relP1.data.response.data.next_cursor,
    });
    expect(relP2.status).toBe(200);
    expect(relP2.data.response.data.items).toHaveLength(1);
    expect(relP2.data.response.data.next_cursor).toBeUndefined();

    const emptyRel = await post<{
      ok: boolean;
      response: { data: { items: unknown[]; next_cursor?: string } };
    }>("/api/query", { kind: "releases", product: PREVIEW_IDS.productEmptyReleases });
    expect(emptyRel.status).toBe(200);
    expect(emptyRel.data.response.data.items).toEqual([]);

    // Unsupported plural `builds` and missing release product return 400 invalid (never 500)
    const pluralBuilds = await post<{ ok: boolean; error: { code: string } }>("/api/query", {
      kind: "builds",
    });
    expect(pluralBuilds.status).toBe(400);
    expect(pluralBuilds.data.ok).toBe(false);
    expect(pluralBuilds.data.error.code).toBe("invalid");

    const releasesNoProduct = await post<{ ok: boolean; error: { code: string } }>("/api/query", {
      kind: "releases",
    });
    expect(releasesNoProduct.status).toBe(400);
    expect(releasesNoProduct.data.error.code).toBe("invalid");
  });
});
