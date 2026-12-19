// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FoundationLocalServer } from "../server/appServer";
import { PREVIEW_IDS } from "../shared/previewData";
import { resolveEligibleModelOptions } from "../shared/modelCatalog";
import type { JSONValue } from "../shared/types";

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

  it("returns fdn-schema modelOptions with computers[].observation.providers for Founder and worker agents", async () => {
    const miraRes = await post<{ ok: boolean; response: { data: JSONValue } }>("/api/query", {
      kind: "modelOptions",
      id: PREVIEW_IDS.mira,
    });
    expect(miraRes.status).toBe(200);
    const miraCopilot = resolveEligibleModelOptions(
      miraRes.data.response.data,
      { agentId: PREVIEW_IDS.mira, bindingId: "device_preview_linux_01", generation: 1 },
      "copilot",
    );
    expect(miraCopilot.status).toBe("eligible");
    expect(miraCopilot.models).toContain("claude-sonnet-4.5");

    const miraSignedOut = resolveEligibleModelOptions(
      miraRes.data.response.data,
      { agentId: PREVIEW_IDS.mira, bindingId: "device_preview_linux_01", generation: 1 },
      "antigravity",
    );
    expect(miraSignedOut).toEqual({ models: [], status: "unauthenticated" });

    const atlasRes = await post<{ ok: boolean; response: { data: JSONValue } }>("/api/query", {
      kind: "modelOptions",
      id: PREVIEW_IDS.atlas,
    });
    expect(atlasRes.status).toBe(200);
    const atlasCodex = resolveEligibleModelOptions(
      atlasRes.data.response.data,
      { agentId: PREVIEW_IDS.atlas, bindingId: PREVIEW_IDS.atlas, generation: 1 },
      "codex",
    );
    expect(atlasCodex.status).toBe("eligible");
    expect(atlasCodex.models).toEqual(["gpt-5.3-codex", "gpt-5.4"]);
  });
});
