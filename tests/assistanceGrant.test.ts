// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FoundationLocalServer } from "../server/appServer";
import {
  assistanceGrantPayloadToJSON,
  buildAssistanceGrantPayload,
  getAgentPublishedScreens,
  validateAssistanceGrantBody,
  validateAssistanceRevokeBody,
  type PublishedScreen,
} from "../shared/assistanceGrant";
import { buildMutationArguments, normalizeMutationStdinBody } from "../shared/commands";
import { PREVIEW_IDS } from "../shared/previewData";
import type { AgentSnapshot, JSONObject } from "../shared/types";
import { checkWritePolicy } from "../shared/writePolicy";

const SYNTH_FOUNDER: JSONObject = {
  id: "agent_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  name: "SynthFounder",
  founder: true,
  active: true,
  mode: "manual",
};

const SYNTH_DELEGATE: JSONObject = {
  id: "agent_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  name: "SynthDelegate",
  founder: false,
  active: true,
  mode: "ai",
};

const SYNTH_WORKER: JSONObject = {
  id: "agent_cccccccccccccccccccccccccccccccc",
  name: "SynthWorker",
  founder: false,
  active: true,
  mode: "ai",
  screens: [
    {
      id: "screen-main",
      name: "Synthetic Virtual Screen",
      scope: "screen",
      width: 1440,
      height: 900,
      primary: true,
      applications: ["browser", "terminal"],
    },
    {
      id: "desktop-full",
      name: "Synthetic Full Desktop",
      scope: "desktop",
      width: 1920,
      height: 1080,
      primary: false,
      applications: ["browser"],
    },
  ],
};

const SYNTH_PROJECT: JSONObject = {
  id: "project_dddddddddddddddddddddddddddddddd",
  name: "SynthProject",
  owner_id: SYNTH_FOUNDER.id,
  delegates: [SYNTH_DELEGATE.id],
  archived: false,
};

describe("typed assistance grant schema and validation", () => {
  const workerScreens: PublishedScreen[] = getAgentPublishedScreens(SYNTH_WORKER);

  it("extracts published screens from agent capabilities", () => {
    expect(workerScreens.map((s) => `${s.id}:${s.scope}`)).toEqual([
      "screen-main:screen",
      "desktop-full:desktop",
    ]);
  });

  it("builds typed Founder tmux grant without legacy unsupported fields", () => {
    const built = buildAssistanceGrantPayload(
      {
        requesterId: SYNTH_FOUNDER.id as string,
        targetId: SYNTH_WORKER.id as string,
        purpose: "authentication",
        mode: "tmux",
        provider: "copilot",
        projectId: SYNTH_PROJECT.id as string,
        reason: "  Authorize synthetic provider login  ",
        durationSeconds: "3600",
        screenId: "screen-main",
        applicationId: "browser",
        desktopFallback: true,
      },
      {
        requesterAgent: SYNTH_FOUNDER,
        targetAgent: SYNTH_WORKER,
        targetScreens: workerScreens,
        projects: [SYNTH_PROJECT],
      },
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const wire = assistanceGrantPayloadToJSON(built.payload);
    expect(wire).toEqual({
      requester_id: SYNTH_FOUNDER.id,
      target_id: SYNTH_WORKER.id,
      project_id: SYNTH_PROJECT.id,
      mode: "tmux",
      purpose: "authentication",
      provider: "copilot",
      reason: "Authorize synthetic provider login",
      duration_seconds: 3600,
    });
    expect(wire).not.toHaveProperty("agent_id");
    expect(wire).not.toHaveProperty("whole_desktop_fallback");
    expect(wire).not.toHaveProperty("screen_id");
    expect(wire).not.toHaveProperty("application_id");
    expect(wire).not.toHaveProperty("desktop_fallback");
  });

  it("omits duration_seconds for permanent Founder grants and requires 1-86400s for delegates", () => {
    const permanentFounder = buildAssistanceGrantPayload(
      {
        requesterId: SYNTH_FOUNDER.id as string,
        targetId: SYNTH_WORKER.id as string,
        purpose: "terminal",
        mode: "tmux",
        provider: "copilot",
        reason: "Founder terminal assistance",
        durationSeconds: "",
      },
      { requesterAgent: SYNTH_FOUNDER, targetAgent: SYNTH_WORKER },
    );
    expect(permanentFounder.ok).toBe(true);
    if (permanentFounder.ok) {
      expect(permanentFounder.payload.duration_seconds).toBeUndefined();
      expect(permanentFounder.payload.provider).toBeUndefined();
    }

    for (const badDuration of ["", "   ", "0", "-1", "86401", "12.5", "abc"]) {
      const rejected = buildAssistanceGrantPayload(
        {
          requesterId: SYNTH_DELEGATE.id as string,
          targetId: SYNTH_WORKER.id as string,
          purpose: "terminal",
          mode: "tmux",
          reason: "Delegate bounded assistance",
          durationSeconds: badDuration,
        },
        { requesterAgent: SYNTH_DELEGATE, targetAgent: SYNTH_WORKER },
      );
      expect(rejected.ok).toBe(false);
    }

    for (const validBoundary of ["1", "86400"]) {
      const okRes = buildAssistanceGrantPayload(
        {
          requesterId: SYNTH_DELEGATE.id as string,
          targetId: SYNTH_WORKER.id as string,
          purpose: "terminal",
          mode: "tmux",
          reason: "Delegate boundary duration",
          durationSeconds: validBoundary,
        },
        { requesterAgent: SYNTH_DELEGATE, targetAgent: SYNTH_WORKER },
      );
      expect(okRes.ok).toBe(true);
      if (okRes.ok) {
        expect(okRes.payload.duration_seconds).toBe(Number(validBoundary));
      }
    }
  });

  it("enforces VNC screen-only vs whole-desktop scope and sharing rules", () => {
    const screenOnly = buildAssistanceGrantPayload(
      {
        requesterId: SYNTH_FOUNDER.id as string,
        targetId: SYNTH_WORKER.id as string,
        purpose: "terminal",
        mode: "vnc",
        screenId: "screen-main",
        applicationId: "browser",
        desktopFallback: false,
        reason: "Inspect synthetic screen",
      },
      { requesterAgent: SYNTH_FOUNDER, targetAgent: SYNTH_WORKER, targetScreens: workerScreens },
    );
    expect(screenOnly.ok).toBe(true);
    if (screenOnly.ok) {
      expect(screenOnly.payload).toMatchObject({
        screen_id: "screen-main",
        application_id: "browser",
      });
      expect(screenOnly.payload.desktop_fallback).toBeUndefined();
    }

    const screenOnlyWithFallback = buildAssistanceGrantPayload(
      {
        requesterId: SYNTH_FOUNDER.id as string,
        targetId: SYNTH_WORKER.id as string,
        purpose: "terminal",
        mode: "vnc",
        screenId: "screen-main",
        desktopFallback: true,
        reason: "Invalid fallback on screen-only display",
      },
      { requesterAgent: SYNTH_FOUNDER, targetAgent: SYNTH_WORKER, targetScreens: workerScreens },
    );
    expect(screenOnlyWithFallback.ok).toBe(false);

    const desktopUnchecked = buildAssistanceGrantPayload(
      {
        requesterId: SYNTH_FOUNDER.id as string,
        targetId: SYNTH_WORKER.id as string,
        purpose: "terminal",
        mode: "vnc",
        screenId: "desktop-full",
        desktopFallback: false,
        reason: "Desktop requires explicit fallback",
      },
      { requesterAgent: SYNTH_FOUNDER, targetAgent: SYNTH_WORKER, targetScreens: workerScreens },
    );
    expect(desktopUnchecked.ok).toBe(false);

    const desktopChecked = buildAssistanceGrantPayload(
      {
        requesterId: SYNTH_FOUNDER.id as string,
        targetId: SYNTH_WORKER.id as string,
        purpose: "terminal",
        mode: "vnc",
        screenId: "desktop-full",
        desktopFallback: true,
        reason: "Explicitly authorized whole desktop",
      },
      { requesterAgent: SYNTH_FOUNDER, targetAgent: SYNTH_WORKER, targetScreens: workerScreens },
    );
    expect(desktopChecked.ok).toBe(true);
    if (desktopChecked.ok) {
      expect(desktopChecked.payload.desktop_fallback).toBe(true);
    }

    const sharingOk = buildAssistanceGrantPayload(
      {
        requesterId: SYNTH_DELEGATE.id as string,
        targetId: SYNTH_WORKER.id as string,
        purpose: "sharing",
        mode: "both",
        provider: "copilot",
        screenId: "screen-main",
        durationSeconds: "1200",
        reason: "Delegate observation window",
      },
      { requesterAgent: SYNTH_DELEGATE, targetAgent: SYNTH_WORKER, targetScreens: workerScreens },
    );
    expect(sharingOk.ok).toBe(true);
    if (sharingOk.ok) {
      expect(sharingOk.payload).toEqual({
        requester_id: SYNTH_DELEGATE.id,
        target_id: SYNTH_WORKER.id,
        mode: "both",
        purpose: "sharing",
        reason: "Delegate observation window",
        duration_seconds: 1200,
      });
    }

    const sharingFounder = buildAssistanceGrantPayload(
      {
        requesterId: SYNTH_FOUNDER.id as string,
        targetId: SYNTH_WORKER.id as string,
        purpose: "sharing",
        mode: "tmux",
        durationSeconds: "1200",
        reason: "Founder cannot receive sharing approval",
      },
      { requesterAgent: SYNTH_FOUNDER, targetAgent: SYNTH_WORKER },
    );
    expect(sharingFounder.ok).toBe(false);
  });

  it("rejects unsupported fields, blank reasons, and invalid wire payloads in CLI builder", () => {
    expect(() =>
      buildMutationArguments({
        kind: "assistanceGrant",
        body: {
          agent_id: SYNTH_WORKER.id,
          provider: "copilot",
          mode: "tmux",
          purpose: "authentication",
          whole_desktop_fallback: false,
        },
      }),
    ).toThrow(/Unsupported assistance grant field/i);

    expect(() =>
      buildMutationArguments({
        kind: "assistanceGrant",
        body: {
          requester_id: SYNTH_FOUNDER.id,
          target_id: SYNTH_WORKER.id,
          mode: "tmux",
          purpose: "authentication",
          reason: "   \t\n ",
        },
      }),
    ).toThrow(/reason/i);

    expect(() =>
      validateAssistanceGrantBody({
        requester_id: SYNTH_DELEGATE.id,
        target_id: SYNTH_WORKER.id,
        mode: "tmux",
        purpose: "authentication",
        reason: "Too long duration",
        duration_seconds: 86401,
      }),
    ).toThrow(/86400/i);

    expect(() =>
      validateAssistanceGrantBody({
        requester_id: SYNTH_DELEGATE.id,
        target_id: SYNTH_WORKER.id,
        mode: "tmux",
        purpose: "authentication",
        reason: "Negative duration",
        duration_seconds: -1,
      }),
    ).toThrow(/negative|86400/i);

    expect(() => validateAssistanceRevokeBody({ reason: "   " })).toThrow(/reason/i);

    const validMutation = {
      kind: "assistanceGrant" as const,
      body: {
        requester_id: SYNTH_FOUNDER.id,
        target_id: SYNTH_WORKER.id,
        mode: "tmux",
        purpose: "authentication",
        provider: "copilot",
        reason: "  Valid reason  ",
        duration_seconds: 900,
      },
    };
    expect(buildMutationArguments(validMutation)).toEqual({
      args: ["assistance", "grant", "--input", "-"],
      usesStdin: true,
    });
    expect(normalizeMutationStdinBody(validMutation)).toEqual({
      requester_id: SYNTH_FOUNDER.id,
      target_id: SYNTH_WORKER.id,
      mode: "tmux",
      purpose: "authentication",
      provider: "copilot",
      reason: "Valid reason",
      duration_seconds: 900,
    });
  });

  it("keeps Founder-only and Manual-mode access rules unchanged for grants and revocations", () => {
    const manualFounder: AgentSnapshot = {
      raw: {},
      id: SYNTH_FOUNDER.id as string,
      name: "SynthFounder",
      mode: "manual",
      revision: 1,
      founder: true,
      active: true,
    };
    const aiFounder: AgentSnapshot = { ...manualFounder, mode: "ai" };
    const manualNonFounder: AgentSnapshot = {
      ...manualFounder,
      id: SYNTH_DELEGATE.id as string,
      name: "SynthDelegate",
      founder: false,
    };

    const grantMutation = {
      kind: "assistanceGrant" as const,
      body: {
        requester_id: SYNTH_FOUNDER.id,
        target_id: SYNTH_WORKER.id,
        mode: "tmux",
        purpose: "authentication",
        reason: "Access rule check",
      },
    };
    const revokeMutation = {
      kind: "assistanceRevoke" as const,
      target: "assistance_11111111111111111111111111111111",
      body: { reason: "Revoke check" },
    };

    expect(checkWritePolicy(manualFounder, grantMutation).allowed).toBe(true);
    expect(checkWritePolicy(manualFounder, revokeMutation).allowed).toBe(true);
    expect(checkWritePolicy(aiFounder, grantMutation).allowed).toBe(false);
    expect(checkWritePolicy(aiFounder, revokeMutation).allowed).toBe(false);
    expect(checkWritePolicy(manualNonFounder, grantMutation).allowed).toBe(false);
    expect(checkWritePolicy(manualNonFounder, revokeMutation).allowed).toBe(false);
  });
});

describe("Assistance grant REST /api/mutate lifecycle in preview mode", () => {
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

  it("authorizes a fixed-expiry Founder grant, verifies parties/scope/expiry, and revokes it", async () => {
    const createRes = await post<{
      ok: boolean;
      response?: { data: JSONObject };
      error?: { code: string; message: string };
    }>("/api/mutate", {
      mutation: {
        kind: "assistanceGrant",
        body: {
          requester_id: PREVIEW_IDS.atlas,
          target_id: PREVIEW_IDS.ember,
          project_id: PREVIEW_IDS.project,
          mode: "tmux",
          purpose: "terminal",
          reason: "Synthetic fixed-expiry delegate grant",
          duration_seconds: 1800,
        },
      },
      operationId: "ui_test_assist_grant_01",
    });

    expect(createRes.status).toBe(200);
    expect(createRes.data.ok).toBe(true);
    const grant = createRes.data.response?.data;
    expect(grant?.requester_id).toBe(PREVIEW_IDS.atlas);
    expect(grant?.target_id).toBe(PREVIEW_IDS.ember);
    expect(grant?.project_id).toBe(PREVIEW_IDS.project);
    expect(grant?.mode).toBe("tmux");
    expect(grant?.purpose).toBe("terminal");
    expect(grant?.active).toBe(true);
    expect((grant?.expires_at as number) - (grant?.created_at as number)).toBe(1800);

    const revokeRes = await post<{
      ok: boolean;
      response?: { data: JSONObject };
    }>("/api/mutate", {
      mutation: {
        kind: "assistanceRevoke",
        target: grant?.id as string,
        revision: grant?.revision as number,
        body: { reason: "Synthetic revocation check" },
      },
      operationId: "ui_test_assist_revoke_01",
    });
    expect(revokeRes.status).toBe(200);
    expect(revokeRes.data.ok).toBe(true);
    expect(revokeRes.data.response?.data.active).toBe(false);
  });

  it("rejects unsupported fields, blank reasons, and invalid delegate durations", async () => {
    const badCases: Array<{ op: string; body: JSONObject }> = [
      {
        op: "ui_test_assist_bad_fields",
        body: {
          agent_id: PREVIEW_IDS.atlas,
          mode: "tmux",
          purpose: "authentication",
          whole_desktop_fallback: false,
        },
      },
      {
        op: "ui_test_assist_blank_reason",
        body: {
          requester_id: PREVIEW_IDS.mira,
          target_id: PREVIEW_IDS.atlas,
          mode: "tmux",
          purpose: "authentication",
          reason: "   ",
        },
      },
      {
        op: "ui_test_assist_delegate_zero",
        body: {
          requester_id: PREVIEW_IDS.atlas,
          target_id: PREVIEW_IDS.ember,
          mode: "tmux",
          purpose: "terminal",
          reason: "Zero duration delegate",
          duration_seconds: 0,
        },
      },
      {
        op: "ui_test_assist_delegate_over_max",
        body: {
          requester_id: PREVIEW_IDS.atlas,
          target_id: PREVIEW_IDS.ember,
          mode: "tmux",
          purpose: "terminal",
          reason: "Over 24h delegate",
          duration_seconds: 86401,
        },
      },
    ];

    for (const tc of badCases) {
      const res = await post<{ ok: boolean; error?: { code: string; message: string } }>(
        "/api/mutate",
        {
          mutation: { kind: "assistanceGrant", body: tc.body },
          operationId: tc.op,
        },
      );
      expect(res.status).toBe(400);
      expect(res.data.ok).toBe(false);
      expect(res.data.error?.code).toBe("invalid");
    }
  });
});
