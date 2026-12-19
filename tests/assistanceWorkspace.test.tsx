import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppProvider } from "../src/state/AppContext";
import { AssistanceWorkspace } from "../src/workspaces/AssistanceWorkspace";
import type { JSONObject, Mutation } from "../shared/types";

const SYNTH_FOUNDER_ID = "agent_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SYNTH_DELEGATE_ID = "agent_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const SYNTH_WORKER_ID = "agent_cccccccccccccccccccccccccccccccc";
const SYNTH_PROJECT_ID = "project_dddddddddddddddddddddddddddddddd";

const SYNTH_AGENTS: JSONObject[] = [
  {
    id: SYNTH_FOUNDER_ID,
    name: "SynthFounder",
    founder: true,
    active: true,
    mode: "manual",
    revision: 1,
  },
  {
    id: SYNTH_DELEGATE_ID,
    name: "SynthDelegate",
    founder: false,
    active: true,
    mode: "ai",
    revision: 1,
  },
  {
    id: SYNTH_WORKER_ID,
    name: "SynthWorker",
    founder: false,
    active: true,
    mode: "ai",
    revision: 1,
    screens: [
      {
        id: "screen-main",
        name: "Worker Display 1",
        scope: "screen",
        width: 1440,
        height: 900,
        primary: true,
        applications: ["browser", "terminal"],
      },
      {
        id: "desktop-full",
        name: "Worker Whole Desktop",
        scope: "desktop",
        width: 1920,
        height: 1080,
        primary: false,
        applications: ["browser"],
      },
    ],
  },
];

const SYNTH_PROJECTS: JSONObject[] = [
  {
    id: SYNTH_PROJECT_ID,
    name: "SynthProject",
    owner_id: SYNTH_FOUNDER_ID,
    delegates: [SYNTH_DELEGATE_ID],
    archived: false,
    revision: 1,
  },
];

function createMockBackend(actor: { id: string; name: string; founder: boolean; mode: "manual" | "ai" }) {
  const mutations: Mutation[] = [];
  let grants: JSONObject[] = [];
  let seq = 1;

  const snapshot = {
    connected: true,
    preview: false,
    settings: { executable: "/usr/bin/agent-cli", configuration: "/tmp/synth/agent.json" },
    availableCommands: ["assistance"],
    unresolvedCount: 0,
    actor: {
      raw: {},
      id: actor.id,
      name: actor.name,
      mode: actor.mode,
      revision: 1,
      founder: actor.founder,
      active: true,
    },
  };

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const jsonResp = (status: number, body: unknown) => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    });

    if (url.endsWith("/api/connection")) {
      return jsonResp(200, { ok: true, snapshot });
    }
    if (url.endsWith("/api/proposals")) {
      return jsonResp(200, { ok: true, items: [] });
    }
    if (url.endsWith("/api/filters") || url.endsWith("/api/chats")) {
      return jsonResp(200, { ok: true, items: [] });
    }
    if (url.endsWith("/api/chat-providers")) {
      return jsonResp(200, { ok: true, providers: [] });
    }
    if (url.endsWith("/api/subscriptions")) {
      return jsonResp(200, { ok: true });
    }
    if (url.endsWith("/api/query")) {
      const q = JSON.parse(String(init?.body ?? "{}")) as { kind: string };
      if (q.kind === "agents") {
        return jsonResp(200, { ok: true, response: { data: SYNTH_AGENTS, operation_id: null, warnings: [] } });
      }
      if (q.kind === "projects") {
        return jsonResp(200, { ok: true, response: { data: SYNTH_PROJECTS, operation_id: null, warnings: [] } });
      }
      if (q.kind === "grants") {
        return jsonResp(200, { ok: true, response: { data: grants, operation_id: null, warnings: [] } });
      }
      if (q.kind === "screens") {
        return jsonResp(200, { ok: true, response: { data: [], operation_id: null, warnings: [] } });
      }
      return jsonResp(200, { ok: true, response: { data: [], operation_id: null, warnings: [] } });
    }
    if (url.endsWith("/api/mutate")) {
      const payload = JSON.parse(String(init?.body ?? "{}")) as { mutation: Mutation; operationId?: string };
      mutations.push(payload.mutation);
      const opId = payload.operationId ?? `op_mock_${seq++}`;

      if (payload.mutation.kind === "assistanceGrant") {
        const b = payload.mutation.body ?? {};
        const createdAt = 1800000000;
        const duration = typeof b.duration_seconds === "number" ? b.duration_seconds : 0;
        const created: JSONObject = {
          id: `assistance_${String(seq++).padStart(32, "0")}`,
          requester_id: b.requester_id ?? "",
          target_id: b.target_id ?? "",
          mode: b.mode ?? "tmux",
          purpose: b.purpose ?? "authentication",
          reason: b.reason ?? "",
          active: true,
          revision: 1,
          created_by: actor.id,
          created_at: createdAt,
          updated_at: createdAt,
          ...(b.project_id ? { project_id: b.project_id } : {}),
          ...(b.provider ? { provider: b.provider } : {}),
          ...(b.screen_id ? { screen_id: b.screen_id } : {}),
          ...(b.application_id ? { application_id: b.application_id } : {}),
          ...(b.desktop_fallback === true ? { desktop_fallback: true } : {}),
          ...(duration > 0 ? { expires_at: createdAt + duration } : {}),
        };
        grants = [created, ...grants];
        return jsonResp(200, {
          ok: true,
          response: { data: created, operation_id: opId, warnings: [] },
          proposal: { id: opId, state: "accepted", result: created },
          snapshot,
        });
      }

      if (payload.mutation.kind === "assistanceRevoke") {
        const gid = payload.mutation.target;
        const existing = grants.find((g) => g.id === gid);
        const revoked: JSONObject = {
          ...(existing ?? { id: gid ?? "" }),
          active: false,
          revision: ((existing?.revision as number) ?? 1) + 1,
        };
        grants = grants.filter((g) => g.id !== gid);
        return jsonResp(200, {
          ok: true,
          response: { data: revoked, operation_id: opId, warnings: [] },
          proposal: { id: opId, state: "accepted", result: revoked },
          snapshot,
        });
      }

      return jsonResp(200, {
        ok: true,
        response: { data: { ok: true }, operation_id: opId, warnings: [] },
        proposal: { id: opId, state: "accepted", result: { ok: true } },
        snapshot,
      });
    }

    return jsonResp(404, { ok: false, error: { code: "not-found", message: "Unknown endpoint", retryable: false } });
  });

  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal(
    "WebSocket",
    class {
      close() {}
    },
  );

  return { mutations, fetchMock };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("AssistanceWorkspace typed Founder grants", () => {
  it("rejects blank reasons and out-of-range delegate durations locally without calling /api/mutate", async () => {
    const { mutations } = createMockBackend({
      id: SYNTH_FOUNDER_ID,
      name: "SynthFounder",
      founder: true,
      mode: "manual",
    });

    render(
      <AppProvider>
        <AssistanceWorkspace />
      </AppProvider>,
    );

    const requesterSelect = await screen.findByLabelText(/Requester/i);
    await waitFor(() => expect((requesterSelect as HTMLSelectElement).value).toBe(SYNTH_FOUNDER_ID));

    // Blank / whitespace-only reason rejected
    fireEvent.change(screen.getByLabelText(/Reason/i), { target: { value: "   " } });
    fireEvent.click(screen.getByRole("button", { name: /Authorize grant/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/non-blank reason/i);
    expect(mutations).toHaveLength(0);

    // Delegate requester requires 1-86400s
    fireEvent.change(requesterSelect, { target: { value: SYNTH_DELEGATE_ID } });
    fireEvent.change(screen.getByLabelText(/Reason/i), { target: { value: "Delegate bounded check" } });

    for (const invalidDuration of ["", "0", "-10", "86401"]) {
      fireEvent.change(screen.getByLabelText(/Duration \(seconds\)/i), {
        target: { value: invalidDuration },
      });
      fireEvent.click(screen.getByRole("button", { name: /Authorize grant/i }));
      expect(await screen.findByRole("alert")).toHaveTextContent(/1 and 86400 seconds/i);
      expect(mutations).toHaveLength(0);
    }
  });

  it("submits typed Founder grant with parties, scope, fixed expiry, and revokes it cleanly", async () => {
    const { mutations } = createMockBackend({
      id: SYNTH_FOUNDER_ID,
      name: "SynthFounder",
      founder: true,
      mode: "manual",
    });

    render(
      <AppProvider>
        <AssistanceWorkspace />
      </AppProvider>,
    );

    const requesterSelect = await screen.findByLabelText(/Requester/i);
    const targetSelect = screen.getByLabelText(/Target agent/i);
    await waitFor(() => expect((requesterSelect as HTMLSelectElement).value).toBe(SYNTH_FOUNDER_ID));

    // Select delegate requester, worker target, project scope, VNC screen-only + app, fixed expiry
    fireEvent.change(requesterSelect, { target: { value: SYNTH_DELEGATE_ID } });
    fireEvent.change(targetSelect, { target: { value: SYNTH_WORKER_ID } });
    fireEvent.change(screen.getByLabelText(/Purpose/i), { target: { value: "terminal" } });
    fireEvent.change(screen.getByLabelText(/Viewer mode/i), { target: { value: "vnc" } });
    fireEvent.change(screen.getByLabelText(/Project scope/i), { target: { value: SYNTH_PROJECT_ID } });

    const screenSelect = await screen.findByLabelText(/Published screen/i);
    fireEvent.change(screenSelect, { target: { value: "screen-main" } });
    fireEvent.change(screen.getByLabelText(/Application/i), { target: { value: "browser" } });
    // Screen-only scope must not show desktop fallback checkbox
    expect(screen.queryByLabelText(/whole-desktop fallback/i)).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/Duration \(seconds\)/i), { target: { value: "1800" } });
    fireEvent.change(screen.getByLabelText(/Reason/i), {
      target: { value: "Synthetic delegate VNC inspection" },
    });

    fireEvent.click(screen.getByRole("button", { name: /Authorize grant/i }));

    await waitFor(() => expect(mutations).toHaveLength(1));
    expect(mutations[0]).toEqual({
      kind: "assistanceGrant",
      body: {
        requester_id: SYNTH_DELEGATE_ID,
        target_id: SYNTH_WORKER_ID,
        project_id: SYNTH_PROJECT_ID,
        mode: "vnc",
        purpose: "terminal",
        screen_id: "screen-main",
        application_id: "browser",
        duration_seconds: 1800,
        reason: "Synthetic delegate VNC inspection",
      },
    });
    expect(mutations[0].body).not.toHaveProperty("agent_id");
    expect(mutations[0].body).not.toHaveProperty("whole_desktop_fallback");
    expect(mutations[0].body).not.toHaveProperty("provider");
    expect(mutations[0].body).not.toHaveProperty("desktop_fallback");

    // Table renders parties, scope, fixed expiry, and Revoke action
    const table = await screen.findByRole("table");
    expect(within(table).getByText("SynthDelegate")).toBeInTheDocument();
    expect(within(table).getByText("SynthWorker")).toBeInTheDocument();
    expect(within(table).getByText(/terminal · vnc/i)).toBeInTheDocument();
    expect(within(table).getByText(/Project: SynthProject/i)).toBeInTheDocument();
    expect(within(table).getByText(/Screen: screen-main \(browser\)/i)).toBeInTheDocument();
    expect(within(table).getByText(/30m fixed/i)).toBeInTheDocument();

    // Revoke active grant
    fireEvent.click(within(table).getByRole("button", { name: /Revoke/i }));
    await waitFor(() => expect(mutations).toHaveLength(2));
    expect(mutations[1].kind).toBe("assistanceRevoke");
    expect(mutations[1].revision).toBe(1);
    expect(mutations[1].body).toEqual({
      reason: "Revoked by Founder from Assistance workspace",
    });
    await waitFor(() => expect(screen.getByText(/No assistance grants\./i)).toBeInTheDocument());
  });

  it("requires explicit desktop_fallback authorization on desktop-scoped displays", async () => {
    const { mutations } = createMockBackend({
      id: SYNTH_FOUNDER_ID,
      name: "SynthFounder",
      founder: true,
      mode: "manual",
    });

    render(
      <AppProvider>
        <AssistanceWorkspace />
      </AppProvider>,
    );

    const targetSelect = await screen.findByLabelText(/Target agent/i);
    await waitFor(() => expect((targetSelect as HTMLSelectElement).value).toBe(SYNTH_DELEGATE_ID));
    fireEvent.change(targetSelect, { target: { value: SYNTH_WORKER_ID } });
    fireEvent.change(screen.getByLabelText(/Viewer mode/i), { target: { value: "vnc" } });

    const screenSelect = await screen.findByLabelText(/Published screen/i);
    fireEvent.change(screenSelect, { target: { value: "desktop-full" } });
    fireEvent.change(screen.getByLabelText(/Reason/i), {
      target: { value: "Desktop scope requires explicit consent" },
    });

    const fallbackBox = await screen.findByLabelText(/Explicitly authorize whole-desktop fallback/i);
    expect(fallbackBox).not.toBeChecked();

    // Unchecked desktop fallback is blocked
    fireEvent.click(screen.getByRole("button", { name: /Authorize grant/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/explicit desktop fallback/i);
    expect(mutations).toHaveLength(0);

    // Checked desktop fallback emits typed desktop_fallback: true
    fireEvent.click(fallbackBox);
    fireEvent.click(screen.getByRole("button", { name: /Authorize grant/i }));
    await waitFor(() => expect(mutations).toHaveLength(1));
    expect(mutations[0].body).toMatchObject({
      requester_id: SYNTH_FOUNDER_ID,
      target_id: SYNTH_WORKER_ID,
      mode: "vnc",
      purpose: "authentication",
      provider: "copilot",
      screen_id: "desktop-full",
      desktop_fallback: true,
      reason: "Desktop scope requires explicit consent",
    });
    expect(mutations[0].body).not.toHaveProperty("whole_desktop_fallback");
  });

  it("hides Founder grant authorization controls for non-Founder accounts without changing access rules", async () => {
    createMockBackend({
      id: SYNTH_DELEGATE_ID,
      name: "SynthDelegate",
      founder: false,
      mode: "manual",
    });

    render(
      <AppProvider>
        <AssistanceWorkspace />
      </AppProvider>,
    );

    expect(
      await screen.findByText(/Only an authenticated Founder can authorize or revoke assistance grants\./i),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Authorize grant/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Revoke/i })).not.toBeInTheDocument();
  });
});
