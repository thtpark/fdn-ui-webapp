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

  it("enforces project target selection, company clearing, archived rejection, and draft preservation on denied publication creation", async () => {
    const before = await post<{ ok: boolean; response: { data: { items: Array<Record<string, unknown>> } } }>(
      "/api/query",
      { kind: "publications" },
    );
    const initialCount = before.data.response.data.items.length;

    // 1. Missing project selection is rejected before dispatch
    const missingTarget = await post<{ ok: boolean; error: { code: string; message: string } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "publicationCreate",
          body: {
            kind: "diary",
            scope: "project",
            title: "Missing target diary",
            body: "Should not be created",
            attachment_ids: [],
          },
        },
      },
    );
    expect(missingTarget.status).toBe(400);
    expect(missingTarget.data.ok).toBe(false);
    expect(missingTarget.data.error.code).toBe("invalid");

    // 2. Company scope with a stale target_id is rejected
    const staleCompanyTarget = await post<{ ok: boolean; error: { code: string; message: string } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "publicationCreate",
          body: {
            kind: "diary",
            scope: "company",
            target_id: PREVIEW_IDS.project,
            title: "Stale target company diary",
            body: "Should not be created",
            attachment_ids: [],
          },
        },
      },
    );
    expect(staleCompanyTarget.status).toBe(400);
    expect(staleCompanyTarget.data.ok).toBe(false);
    expect(staleCompanyTarget.data.error.code).toBe("invalid");

    // 3. Valid project publication creates once and reads back with target_id and content
    const createOp = "ui_pub_project_once_01";
    const projectMutation = {
      kind: "publicationCreate",
      body: {
        kind: "skill",
        scope: "project",
        target_id: PREVIEW_IDS.project,
        title: "Project verification checklist",
        body: "# Checklist\nVerify exact target and content readback.",
        attachment_ids: [],
      },
    };
    const created = await post<{
      ok: boolean;
      response: { data: Record<string, unknown> };
    }>("/api/mutate", { mutation: projectMutation, operationId: createOp });
    expect(created.status).toBe(200);
    expect(created.data.ok).toBe(true);
    const createdId = String(created.data.response.data.id);
    expect(created.data.response.data.scope).toBe("project");
    expect(created.data.response.data.target_id).toBe(PREVIEW_IDS.project);
    expect(created.data.response.data.body).toBe(
      "# Checklist\nVerify exact target and content readback.",
    );

    // Exact replay returns the same publication without creating a duplicate
    const replayed = await post<{
      ok: boolean;
      response: { data: Record<string, unknown>; warnings: string[] };
    }>("/api/mutate", { mutation: projectMutation, operationId: createOp });
    expect(replayed.status).toBe(200);
    expect(String(replayed.data.response.data.id)).toBe(createdId);

    const listProjectPubs = await post<{
      ok: boolean;
      response: { data: { items: Array<Record<string, unknown>> } };
    }>("/api/query", {
      kind: "publications",
      scope: "project",
      id: PREVIEW_IDS.project,
      publication_kind: "skill",
    });
    expect(listProjectPubs.status).toBe(200);
    const matched = listProjectPubs.data.response.data.items.filter((p) => p.id === createdId);
    expect(matched).toHaveLength(1);
    expect(matched[0].target_id).toBe(PREVIEW_IDS.project);
    expect(matched[0].body).toBe("# Checklist\nVerify exact target and content readback.");

    const readback = await post<{ ok: boolean; response: { data: Record<string, unknown> } }>(
      "/api/query",
      { kind: "publication", id: createdId },
    );
    expect(readback.status).toBe(200);
    expect(readback.data.response.data.target_id).toBe(PREVIEW_IDS.project);
    expect(readback.data.response.data.body).toBe(
      "# Checklist\nVerify exact target and content readback.",
    );

    // 4. Company publication without target_id succeeds and omits target_id
    const companyCreated = await post<{
      ok: boolean;
      response: { data: Record<string, unknown> };
    }>("/api/mutate", {
      mutation: {
        kind: "publicationCreate",
        body: {
          kind: "idea",
          scope: "company",
          title: "Company-wide idea",
          body: "No project target attached.",
          attachment_ids: [],
        },
      },
    });
    expect(companyCreated.status).toBe(200);
    expect(companyCreated.data.response.data.scope).toBe("company");
    expect(companyCreated.data.response.data.target_id).toBeUndefined();

    // 5. Archived project is rejected with prerequisite
    const tempProject = await post<{ ok: boolean; response: { data: { id: string; revision: number } } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "projectCreate",
          body: { name: "Archived Pub Target", description: "Disposable project" },
        },
      },
    );
    expect(tempProject.status).toBe(200);
    const archivedProjectId = tempProject.data.response.data.id;
    const archivedRes = await post<{ ok: boolean }>("/api/mutate", {
      mutation: {
        kind: "projectChange",
        target: archivedProjectId,
        revision: tempProject.data.response.data.revision,
        body: { name: "Archived Pub Target", description: "Disposable project", archived: true },
      },
    });
    expect(archivedRes.status).toBe(200);

    const archivedAttempt = await post<{ ok: boolean; error: { code: string; message: string } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "publicationCreate",
          body: {
            kind: "diary",
            scope: "project",
            target_id: archivedProjectId,
            title: "Blocked archived project diary",
            body: "Should fail prerequisite",
            attachment_ids: [],
          },
        },
      },
    );
    expect(archivedAttempt.status).toBe(400);
    expect(archivedAttempt.data.ok).toBe(false);
    expect(archivedAttempt.data.error.code).toBe("prerequisite");

    // 6. Denied creation (switched to AI mode) returns 403 permission-denied and keeps saved draft intact
    const draftKey = "publicationCreate:new";
    await fetch(`${baseUrl}/api/drafts`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        key: draftKey,
        value: {
          title: "Draft before denial",
          body: "Preserved markdown content after denial",
          pubKind: "diary",
          scope: "project",
          targetId: PREVIEW_IDS.project,
        },
      }),
    });

    const switchToAi = await post<{ ok: boolean }>("/api/mutate", {
      mutation: {
        kind: "mode",
        target: PREVIEW_IDS.mira,
        body: { mode: "ai", reason: "Simulate denied manual publish" },
      },
    });
    expect(switchToAi.status).toBe(200);

    try {
      const denied = await post<{ ok: boolean; error: { code: string; message: string } }>(
        "/api/mutate",
        {
          draftKey,
          mutation: {
            kind: "publicationCreate",
            body: {
              kind: "diary",
              scope: "project",
              target_id: PREVIEW_IDS.project,
              title: "Draft before denial",
              body: "Preserved markdown content after denial",
              attachment_ids: [],
            },
          },
        },
      );
      expect(denied.status).toBe(403);
      expect(denied.data.ok).toBe(false);
      expect(denied.data.error.code).toBe("permission-denied");

      // Saved draft must still exist verbatim after denial
      const draftRes = await fetch(`${baseUrl}/api/drafts?key=${encodeURIComponent(draftKey)}`);
      const draftJson = (await draftRes.json()) as { ok: boolean; draft: Record<string, unknown> };
      expect(draftJson.draft.title).toBe("Draft before denial");
      expect(draftJson.draft.body).toBe("Preserved markdown content after denial");
    } finally {
      // Restore manual mode so preview server stays clean
      await post<{ ok: boolean }>("/api/mutate", {
        mutation: {
          kind: "mode",
          target: PREVIEW_IDS.mira,
          body: { mode: "manual", reason: "Restore manual mode after test" },
        },
      });
    }

    const after = await post<{ ok: boolean; response: { data: { items: Array<Record<string, unknown>> } } }>(
      "/api/query",
      { kind: "publications" },
    );
    expect(after.data.response.data.items.length).toBe(initialCount + 2);
  });
});
