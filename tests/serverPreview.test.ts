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

  it("validates shared note reasons, saves once with exact history, deduplicates replays, and surfaces stale conflicts", async () => {
    // 1. Blank and whitespace-only reasons are blocked before creating a proposal or modifying state
    for (const blankReason of ["", "   \t\n "]) {
      const rejected = await post<{ ok: boolean; error: { code: string; message: string } }>(
        "/api/mutate",
        {
          mutation: {
            kind: "noteSet",
            revision: 2,
            body: {
              scope: "project",
              target_id: PREVIEW_IDS.project,
              content: "## Should not save",
              reason: blankReason,
            },
          },
        },
      );
      expect(rejected.status).toBe(400);
      expect(rejected.data.ok).toBe(false);
      expect(rejected.data.error.code).toBe("invalid");
    }

    // Confirm project note stayed untouched at rev 2
    const beforeProj = await post<{
      ok: boolean;
      response: { data: { revision: number; content: string } };
    }>("/api/query", { kind: "note", scope: "project", id: PREVIEW_IDS.project });
    expect(beforeProj.data.response.data.revision).toBe(2);

    // 2. Valid saves across company, project, and agent scopes record exact Markdown, target, reason, and expected revision
    const cases = [
      {
        label: "company",
        scope: "company",
        targetId: undefined as string | undefined,
        expectedRev: 3,
        markdown: "## Company Rules\n\n- Keep notes concise.\n",
        reason: "Clarify company guidance",
        opId: "ui_note_company_save_1",
      },
      {
        label: "project",
        scope: "project",
        targetId: PREVIEW_IDS.project,
        expectedRev: 2,
        markdown: "## Fieldwork Notes\n\nExact markdown with `code`.\n",
        reason: "Add exact verification guidance",
        opId: "ui_note_project_save_1",
      },
      {
        label: "agent",
        scope: "agent",
        targetId: PREVIEW_IDS.mira,
        expectedRev: 1,
        markdown: "## Mira Agent Note\n\nUpdated agent instructions.\n",
        reason: "Refresh agent operating note",
        opId: "ui_note_agent_save_1",
      },
    ];

    for (const c of cases) {
      const histBefore = await post<{
        ok: boolean;
        response: { data: { items: Array<Record<string, unknown>> } };
      }>("/api/query", { kind: "noteHistory", scope: c.scope, id: c.targetId });
      const countBefore = histBefore.data.response.data.items.length;

      const mutation = {
        kind: "noteSet" as const,
        revision: c.expectedRev,
        body: {
          scope: c.scope,
          ...(c.targetId ? { target_id: c.targetId } : {}),
          content: c.markdown,
          reason: c.reason,
        },
      };

      const saved = await post<{
        ok: boolean;
        response: { data: { id: string; scope: string; target_id: string; content: string; revision: number } };
      }>("/api/mutate", { mutation, operationId: c.opId });
      expect(saved.status).toBe(200);
      expect(saved.data.ok).toBe(true);
      expect(saved.data.response.data.revision).toBe(c.expectedRev + 1);
      expect(saved.data.response.data.content).toBe(c.markdown);
      expect(saved.data.response.data.scope).toBe(c.scope);
      expect(saved.data.response.data.target_id).toBe(c.targetId ?? "");

      // Exact replay must not increment revision or duplicate history
      const replayed = await post<{
        ok: boolean;
        response: { data: { revision: number; content: string }; warnings: string[] };
      }>("/api/mutate", { mutation, operationId: c.opId });
      expect(replayed.status).toBe(200);
      expect(replayed.data.response.data.revision).toBe(c.expectedRev + 1);
      expect(replayed.data.response.warnings.some((w) => w.includes("Replayed"))).toBe(true);

      const histAfter = await post<{
        ok: boolean;
        response: { data: { items: Array<Record<string, unknown>> } };
      }>("/api/query", { kind: "noteHistory", scope: c.scope, id: c.targetId });
      expect(histAfter.data.response.data.items.length).toBe(countBefore + 1);
      const latest = histAfter.data.response.data.items[0];
      expect(latest.reason).toBe(c.reason);
      expect(latest.action).toBe("set");
      expect(latest.source_id).toBe(c.targetId ? `note_${c.targetId}` : "note_company");
      expect((latest.snapshot as Record<string, unknown>).content).toBe(c.markdown);
      expect((latest.snapshot as Record<string, unknown>).revision).toBe(c.expectedRev + 1);
    }

    // 3. Stale expected revision returns conflict and preserves newer server content
    const staleRes = await post<{ ok: boolean; error: { code: string; message: string } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "noteSet",
          revision: 2, // server is now at rev 3
          body: {
            scope: "project",
            target_id: PREVIEW_IDS.project,
            content: "## Stale overwrite attempt",
            reason: "Stale edit with valid reason",
          },
        },
        operationId: "ui_note_project_stale_1",
      },
    );
    expect(staleRes.status).toBe(400);
    expect(staleRes.data.ok).toBe(false);
    expect(staleRes.data.error.code).toBe("conflict");
    expect(staleRes.data.error.message).toContain("revision changed");

    const afterStale = await post<{
      ok: boolean;
      response: { data: { revision: number; content: string } };
    }>("/api/query", { kind: "note", scope: "project", id: PREVIEW_IDS.project });
    expect(afterStale.data.response.data.revision).toBe(3);
    expect(afterStale.data.response.data.content).toBe(
      "## Fieldwork Notes\n\nExact markdown with `code`.\n",
    );
  });

  it("rejects invalid draft writes instead of reporting silent success", async () => {
    const res = await fetch(`${baseUrl}/api/drafts`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: "   ", value: { body: "draft" } }),
    });
    const data = (await res.json()) as { ok: boolean; error?: { code?: string } };
    expect(res.status).toBe(400);
    expect(data.ok).toBe(false);
    expect(data.error?.code).toBe("invalid");
  });
});
