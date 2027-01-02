import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildMutationArguments,
  buildSignInRequestPayload,
  requiresProtectedTerminal,
  resolveEditorInitialProjectId,
} from "@shared/commands";
import { PreviewCLIEngine, PREVIEW_IDS } from "@shared/previewData";
import type {
  ConnectionSnapshot,
  EditorRequest,
  HumanHelpRequest,
  JSONObject,
  Mutation,
  ReadQuery,
} from "@shared/types";
import { EditorModal } from "../src/components/EditorModal";
import { HumanHelpModal } from "../src/components/HumanHelpModal";
import { AppProvider, useApp } from "../src/state/AppContext";
import { AssistanceWorkspace } from "../src/workspaces/AssistanceWorkspace";
import { RegistryWorkspace } from "../src/workspaces/RegistryWorkspace";

const FOUNDER_ID = "agent_11111111111111111111111111111111";
const TARGET_ID = "agent_22222222222222222222222222222222";
const ACTIVE_PROJECT_ID = "project_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const ARCHIVED_PROJECT_ID = "project_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

const ACTIVE_PROJECT: JSONObject = {
  id: ACTIVE_PROJECT_ID,
  name: "Active MVP",
  description: "Active project",
  owner_id: FOUNDER_ID,
  delegates: [FOUNDER_ID],
  revision: 2,
  epoch: 1,
  archived: false,
};

const ARCHIVED_PROJECT: JSONObject = {
  id: ARCHIVED_PROJECT_ID,
  name: "Archived Legacy",
  description: "Archived first project",
  owner_id: FOUNDER_ID,
  delegates: [FOUNDER_ID],
  revision: 3,
  epoch: 2,
  archived: true,
};

const FOUNDER_AGENT: JSONObject = {
  id: FOUNDER_ID,
  name: "Founder",
  founder: true,
  active: true,
  mode: "manual",
  revision: 2,
  screens: [],
};

const TARGET_AGENT: JSONObject = {
  id: TARGET_ID,
  name: "WorkerAgent",
  founder: false,
  active: true,
  mode: "ai",
  revision: 4,
  screens: [],
};

class MockWebSocket {
  public onopen: (() => void) | null = null;
  public onmessage: ((ev: { data: string }) => void) | null = null;
  public onclose: (() => void) | null = null;
  public closed = false;

  constructor(public readonly url: string) {
    queueMicrotask(() => {
      if (!this.closed) this.onopen?.();
    });
  }

  public close(): void {
    this.closed = true;
  }
}

interface StubBackendOptions {
  projects: JSONObject[];
  agents?: JSONObject[];
}

function installStubBackend(options: StubBackendOptions) {
  const projects = options.projects;
  const agents = options.agents ?? [FOUNDER_AGENT, TARGET_AGENT];
  const mutateCalls: Array<{ mutation: Mutation; operationId?: string }> = [];
  const terminalOpenCalls: unknown[] = [];

  const snapshot: ConnectionSnapshot = {
    connected: true,
    preview: false,
    settings: { executable: "/usr/bin/agent-cli", configuration: "" },
    binding: {
      instance_id: "inst_signin_scope_test",
      agent_id: FOUNDER_ID,
      device_id: "dev_signin_scope_test",
      generation: 1,
    },
    actor: {
      raw: FOUNDER_AGENT,
      id: FOUNDER_ID,
      name: "Founder",
      mode: "manual",
      revision: 2,
      founder: true,
      active: true,
    },
    availableCommands: ["agent", "task", "project", "share", "assistance"],
    unresolvedCount: 0,
  };

  const jsonRes = (status: number, body: unknown) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl = typeof input === "string" ? input : input.toString();
    const url = new URL(rawUrl, "http://127.0.0.1:4177");
    const method = (init?.method ?? "GET").toUpperCase();
    const parsedBody = init?.body ? JSON.parse(String(init.body)) : {};

    if (url.pathname === "/api/terminal/open") {
      terminalOpenCalls.push(parsedBody);
      return jsonRes(500, {
        ok: false,
        error: { code: "unexpected", message: "Tests must not start sign-in.", retryable: false },
      });
    }
    if (url.pathname === "/api/connection" && method === "GET") {
      return jsonRes(200, { ok: true, snapshot });
    }
    if (url.pathname === "/api/discover-cli" && method === "GET") {
      return jsonRes(200, { ok: true, candidates: [], recommended: null });
    }
    if (url.pathname === "/api/subscriptions" && method === "POST") {
      return jsonRes(200, { ok: true });
    }
    if (
      [
        "/api/proposals",
        "/api/diagnostics-cache",
        "/api/saved-filters",
        "/api/chat/conversations",
      ].includes(url.pathname) &&
      method === "GET"
    ) {
      return jsonRes(200, { ok: true, items: [] });
    }
    if (url.pathname === "/api/chat/providers" && method === "GET") {
      return jsonRes(200, { ok: true, providers: [] });
    }
    if (url.pathname === "/api/drafts") {
      if (method === "GET") return jsonRes(200, { ok: true, draft: null });
      return jsonRes(200, { ok: true });
    }
    if (url.pathname === "/api/query" && method === "POST") {
      const q = parsedBody as ReadQuery;
      switch (q.kind) {
        case "status":
          return jsonRes(200, { ok: true, response: { data: { agent: FOUNDER_AGENT }, warnings: [] } });
        case "agents":
          return jsonRes(200, { ok: true, response: { data: { items: agents }, warnings: [] } });
        case "agent": {
          const found = agents.find((a) => a.id === q.id) ?? TARGET_AGENT;
          return jsonRes(200, { ok: true, response: { data: found, warnings: [] } });
        }
        case "projects":
          return jsonRes(200, { ok: true, response: { data: { items: projects }, warnings: [] } });
        case "diagnostics":
          return jsonRes(200, { ok: true, response: { data: { agent_id: q.id }, warnings: [] } });
        case "modelOptions":
          return jsonRes(200, { ok: true, response: { data: { computers: [] }, warnings: [] } });
        case "sharing":
          return jsonRes(200, {
            ok: true,
            response: {
              data: {
                agent_id: q.id ?? TARGET_ID,
                terminals: [],
                terminal_id: "",
                screen_id: "",
                revision: 1,
                selection_revision: 1,
              },
              warnings: [],
            },
          });
        default:
          return jsonRes(200, { ok: true, response: { data: { items: [] }, warnings: [] } });
      }
    }
    if (url.pathname === "/api/mutate" && method === "POST") {
      const req = parsedBody as { mutation: Mutation; operationId?: string };
      mutateCalls.push(req);
      const opId = req.operationId || `ui_stub_${mutateCalls.length}`;

      if (req.mutation.kind === "signInRequest") {
        const body = req.mutation.body ?? {};
        if (typeof body.project_id === "string" && body.project_id !== "") {
          const proj = projects.find((p) => p.id === body.project_id);
          if (!proj) {
            return jsonRes(404, {
              ok: false,
              error: { code: "not-found", message: "project not found", retryable: false },
              snapshot,
            });
          }
          if (proj.archived === true) {
            return jsonRes(403, {
              ok: false,
              error: {
                code: "permission-denied",
                message: "authentication refresh project is archived",
                retryable: false,
              },
              snapshot,
            });
          }
        }
        return jsonRes(200, {
          ok: true,
          response: {
            data: {
              id: `message_stub_${mutateCalls.length}`,
              recipient_id: req.mutation.target ?? "",
              kind: "authentication-refresh",
              authentication_refresh: req.mutation.body ?? {},
            },
            operation_id: opId,
            warnings: [],
          },
          proposal: { id: opId, state: "accepted" },
          snapshot,
        });
      }

      return jsonRes(200, {
        ok: true,
        response: {
          data: { id: `record_stub_${mutateCalls.length}`, ...(req.mutation.body ?? {}) },
          operation_id: opId,
          warnings: [],
        },
        proposal: { id: opId, state: "accepted" },
        snapshot,
      });
    }

    return jsonRes(200, { ok: true });
  });

  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);

  return { mutateCalls, terminalOpenCalls, fetchMock };
}

const ModalAndStateHost: React.FC<{
  editorToOpen?: Omit<EditorRequest, "id">;
  humanHelpToOpen?: Omit<HumanHelpRequest, "id">;
  children?: React.ReactNode;
}> = ({ editorToOpen, humanHelpToOpen, children }) => {
  const {
    projects,
    agents,
    getResource,
    editorRequest,
    openEditor,
    humanHelpRequest,
    openHumanHelp,
    terminalRequest,
  } = useApp();
  const projectsLoaded = getResource({ kind: "projects" }).value !== undefined;

  return (
    <div>
      <div
        data-testid="fixture-state"
        data-projects-loaded={projectsLoaded ? "true" : "false"}
        data-projects-count={String(projects.length)}
        data-first-project={String(projects[0]?.id ?? "")}
        data-agents-count={String(agents.length)}
        data-terminal-open={terminalRequest ? "true" : "false"}
      />
      {editorToOpen && (
        <button type="button" onClick={() => openEditor(editorToOpen)}>
          Open stub editor
        </button>
      )}
      {humanHelpToOpen && (
        <button type="button" onClick={() => openHumanHelp(humanHelpToOpen)}>
          Open human help
        </button>
      )}
      {children}
      {humanHelpRequest && <HumanHelpModal request={humanHelpRequest} />}
      {editorRequest && <EditorModal key={editorRequest.id} request={editorRequest} />}
    </div>
  );
};

async function waitForLoadedProjects(expectedCount: number, expectedFirstId: string) {
  await waitFor(() => {
    const probe = screen.getByTestId("fixture-state");
    expect(probe).toHaveAttribute("data-agents-count", "2");
    expect(probe).toHaveAttribute("data-projects-loaded", "true");
    expect(probe).toHaveAttribute("data-projects-count", String(expectedCount));
    expect(probe).toHaveAttribute("data-first-project", expectedFirstId);
  });
}

describe("Web sign-in request project scope handling", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("omits unselected project_id for signInRequest helpers while preserving explicit scope and taskCreate defaults", () => {
    const projectLists: Array<{ label: string; list: JSONObject[]; expectedTaskDefault: string }> = [
      { label: "empty", list: [], expectedTaskDefault: "" },
      {
        label: "active-first",
        list: [ACTIVE_PROJECT, ARCHIVED_PROJECT],
        expectedTaskDefault: ACTIVE_PROJECT_ID,
      },
      {
        label: "archived-first",
        list: [ARCHIVED_PROJECT, ACTIVE_PROJECT],
        expectedTaskDefault: ARCHIVED_PROJECT_ID,
      },
    ];

    for (const tc of projectLists) {
      expect(resolveEditorInitialProjectId("signInRequest", undefined, tc.list)).toBe("");
      expect(resolveEditorInitialProjectId("signInRequest", {}, tc.list)).toBe("");
      expect(resolveEditorInitialProjectId("signInRequest", { project_id: "" }, tc.list)).toBe("");
      expect(resolveEditorInitialProjectId("signInRequest", { project_id: "   " }, tc.list)).toBe("");
      expect(
        resolveEditorInitialProjectId(
          "signInRequest",
          { project_id: `  ${ACTIVE_PROJECT_ID}  ` },
          tc.list,
        ),
      ).toBe(ACTIVE_PROJECT_ID);

      expect(resolveEditorInitialProjectId("taskCreate", undefined, tc.list)).toBe(
        tc.expectedTaskDefault,
      );
      expect(
        resolveEditorInitialProjectId("taskCreate", { project_id: ACTIVE_PROJECT_ID }, tc.list),
      ).toBe(ACTIVE_PROJECT_ID);
    }

    const agentWide = buildSignInRequestPayload({
      provider: " codex ",
      reason: "  Rotate expired session  ",
    });
    expect(agentWide).toEqual({ provider: "codex", reason: "Rotate expired session" });
    expect("project_id" in agentWide).toBe(false);

    const blankProject = buildSignInRequestPayload({
      provider: "copilot",
      reason: "Agent-wide refresh",
      projectId: "   ",
    });
    expect(blankProject).toEqual({ provider: "copilot", reason: "Agent-wide refresh" });
    expect("project_id" in blankProject).toBe(false);

    const scoped = buildSignInRequestPayload({
      provider: "antigravity",
      reason: "Project-scoped refresh",
      projectId: ` ${ACTIVE_PROJECT_ID} `,
    });
    expect(scoped).toEqual({
      provider: "antigravity",
      reason: "Project-scoped refresh",
      project_id: ACTIVE_PROJECT_ID,
    });

    const cliMutation: Mutation = {
      kind: "signInRequest",
      target: TARGET_ID,
      body: agentWide,
    };
    expect(requiresProtectedTerminal(cliMutation)).toBe(false);
    expect(buildMutationArguments(cliMutation)).toEqual({
      args: ["agent", "request-sign-in", TARGET_ID, "--input", "-"],
      usesStdin: true,
    });
  });

  it("enforces archived-project parity in PreviewCLIEngine without blocking agent-wide requests", () => {
    const engine = new PreviewCLIEngine();
    // Archive the first preview project
    engine.mutate(
      {
        kind: "projectChange",
        target: PREVIEW_IDS.project,
        body: { archived: true },
      },
      "op_archive_first_project",
    );

    // Agent-wide sign-in request omits project_id and succeeds
    const agentWideRes = engine.mutate(
      {
        kind: "signInRequest",
        target: PREVIEW_IDS.atlas,
        body: buildSignInRequestPayload({
          provider: "codex",
          reason: "Refresh expired codex sign-in",
        }),
      },
      "op_signin_agent_wide",
    );
    const agentWideData = agentWideRes.data as JSONObject;
    expect(agentWideData.agent_id).toBe(PREVIEW_IDS.atlas);
    expect(agentWideData.provider).toBe("codex");
    expect(agentWideData.reason).toBe("Refresh expired codex sign-in");
    expect("project_id" in agentWideData).toBe(false);

    // Explicit active project scope is preserved and succeeds
    const activeScopedRes = engine.mutate(
      {
        kind: "signInRequest",
        target: PREVIEW_IDS.atlas,
        body: buildSignInRequestPayload({
          provider: "copilot",
          reason: "Project-scoped refresh",
          projectId: PREVIEW_IDS.foundationProject,
        }),
      },
      "op_signin_active_scoped",
    );
    expect((activeScopedRes.data as JSONObject).project_id).toBe(PREVIEW_IDS.foundationProject);

    // Explicit archived project scope fails just like the Foundation server
    expect(() =>
      engine.mutate(
        {
          kind: "signInRequest",
          target: PREVIEW_IDS.atlas,
          body: buildSignInRequestPayload({
            provider: "copilot",
            reason: "Explicit archived project",
            projectId: PREVIEW_IDS.project,
          }),
        },
        "op_signin_archived_scoped",
      ),
    ).toThrow(/archived/i);

    // Unknown explicit project fails with not-found
    expect(() =>
      engine.mutate(
        {
          kind: "signInRequest",
          target: PREVIEW_IDS.atlas,
          body: buildSignInRequestPayload({
            provider: "copilot",
            reason: "Unknown explicit project",
            projectId: "project_99999999999999999999999999999999",
          }),
        },
        "op_signin_unknown_scoped",
      ),
    ).toThrow(/not found/i);
  });

  it.each([
    {
      label: "empty project list",
      projects: [] as JSONObject[],
      firstProjectId: "",
      provider: "copilot",
      reason: "Refresh copilot token without projects",
    },
    {
      label: "active-first project list",
      projects: [ACTIVE_PROJECT, ARCHIVED_PROJECT],
      firstProjectId: ACTIVE_PROJECT_ID,
      provider: "codex",
      reason: "Refresh codex token agent-wide",
    },
    {
      label: "archived-first project list",
      projects: [ARCHIVED_PROJECT, ACTIVE_PROJECT],
      firstProjectId: ARCHIVED_PROJECT_ID,
      provider: "antigravity",
      reason: "Refresh antigravity token when first project is archived",
    },
  ])(
    "omits project_id and preserves target, provider, and reason for agent-wide EditorModal signInRequest ($label)",
    async ({ projects, firstProjectId, provider, reason }) => {
      const { mutateCalls, terminalOpenCalls } = installStubBackend({ projects });

      render(
        <AppProvider>
          <ModalAndStateHost
            editorToOpen={{
              kind: "signInRequest",
              target: TARGET_ID,
              contextTitle: "WorkerAgent",
            }}
          />
        </AppProvider>,
      );

      await waitForLoadedProjects(projects.length, firstProjectId);

      fireEvent.click(screen.getByRole("button", { name: "Open stub editor" }));
      expect(await screen.findByText(/Request fresh provider sign-in/i)).toBeInTheDocument();

      // Form renders no Project selector; only Provider select is shown
      expect(screen.queryByText(/^Project$/i)).not.toBeInTheDocument();
      const selects = screen.getAllByRole("combobox");
      expect(selects).toHaveLength(1);
      fireEvent.change(selects[0], { target: { value: provider } });

      fireEvent.change(screen.getByLabelText(/Non-secret reason/i), {
        target: { value: `  ${reason}  ` },
      });
      fireEvent.click(screen.getByRole("button", { name: /^Publish$/i }));

      await waitFor(() => {
        expect(mutateCalls).toHaveLength(1);
      });
      await waitFor(() => {
        expect(screen.queryByText(/Request fresh provider sign-in/i)).not.toBeInTheDocument();
      });

      const sent = mutateCalls[0].mutation;
      expect(sent.kind).toBe("signInRequest");
      expect(sent.target).toBe(TARGET_ID);
      expect(sent.body).toEqual({ provider, reason });
      expect("project_id" in (sent.body ?? {})).toBe(false);
      expect(terminalOpenCalls).toHaveLength(0);
      expect(screen.getByTestId("fixture-state")).toHaveAttribute("data-terminal-open", "false");
    },
  );

  it.each([
    { label: "empty project list", projects: [] as JSONObject[], firstProjectId: "" },
    {
      label: "active-first project list",
      projects: [ACTIVE_PROJECT, ARCHIVED_PROJECT],
      firstProjectId: ACTIVE_PROJECT_ID,
    },
    {
      label: "archived-first project list",
      projects: [ARCHIVED_PROJECT, ACTIVE_PROJECT],
      firstProjectId: ARCHIVED_PROJECT_ID,
    },
  ])(
    "preserves intentional project_id on signInRequest when explicitly supplied ($label)",
    async ({ projects, firstProjectId }) => {
      const { mutateCalls, terminalOpenCalls } = installStubBackend({ projects });

      render(
        <AppProvider>
          <ModalAndStateHost
            editorToOpen={{
              kind: "signInRequest",
              target: TARGET_ID,
              contextTitle: "WorkerAgent",
              initial: {
                provider: "codex",
                project_id: `  ${ACTIVE_PROJECT_ID}  `,
              },
            }}
          />
        </AppProvider>,
      );

      await waitForLoadedProjects(projects.length, firstProjectId);

      fireEvent.click(screen.getByRole("button", { name: "Open stub editor" }));
      expect(await screen.findByText(/Request fresh provider sign-in/i)).toBeInTheDocument();

      fireEvent.change(screen.getByLabelText(/Non-secret reason/i), {
        target: { value: "Scoped project refresh" },
      });
      fireEvent.click(screen.getByRole("button", { name: /^Publish$/i }));

      await waitFor(() => {
        expect(mutateCalls).toHaveLength(1);
      });

      const sent = mutateCalls[0].mutation;
      expect(sent.kind).toBe("signInRequest");
      expect(sent.target).toBe(TARGET_ID);
      expect(sent.body).toEqual({
        provider: "codex",
        reason: "Scoped project refresh",
        project_id: ACTIVE_PROJECT_ID,
      });
      expect(terminalOpenCalls).toHaveLength(0);
      expect(screen.getByTestId("fixture-state")).toHaveAttribute("data-terminal-open", "false");
    },
  );

  it("omits blank initial project_id on signInRequest even when projects[0] is archived", async () => {
    const { mutateCalls, terminalOpenCalls } = installStubBackend({
      projects: [ARCHIVED_PROJECT, ACTIVE_PROJECT],
    });

    render(
      <AppProvider>
        <ModalAndStateHost
          editorToOpen={{
            kind: "signInRequest",
            target: TARGET_ID,
            contextTitle: "WorkerAgent",
            initial: { provider: "copilot", project_id: "   " },
          }}
        />
      </AppProvider>,
    );

    await waitForLoadedProjects(2, ARCHIVED_PROJECT_ID);

    fireEvent.click(screen.getByRole("button", { name: "Open stub editor" }));
    expect(await screen.findByText(/Request fresh provider sign-in/i)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/Non-secret reason/i), {
      target: { value: "Blank initial project stays agent-wide" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Publish$/i }));

    await waitFor(() => {
      expect(mutateCalls).toHaveLength(1);
    });
    await waitFor(() => {
      expect(screen.queryByText(/Request fresh provider sign-in/i)).not.toBeInTheDocument();
    });

    expect(mutateCalls[0].mutation).toEqual({
      kind: "signInRequest",
      target: TARGET_ID,
      body: {
        provider: "copilot",
        reason: "Blank initial project stays agent-wide",
      },
    });
    expect("project_id" in (mutateCalls[0].mutation.body ?? {})).toBe(false);
    expect(terminalOpenCalls).toHaveLength(0);
  });

  it("preserves an intentionally supplied archived project_id and surfaces server rejection without starting sign-in", async () => {
    const { mutateCalls, terminalOpenCalls } = installStubBackend({
      projects: [ARCHIVED_PROJECT, ACTIVE_PROJECT],
    });

    render(
      <AppProvider>
        <ModalAndStateHost
          editorToOpen={{
            kind: "signInRequest",
            target: TARGET_ID,
            contextTitle: "WorkerAgent",
            initial: { provider: "codex", project_id: ARCHIVED_PROJECT_ID },
          }}
        />
      </AppProvider>,
    );

    await waitForLoadedProjects(2, ARCHIVED_PROJECT_ID);

    fireEvent.click(screen.getByRole("button", { name: "Open stub editor" }));
    expect(await screen.findByText(/Request fresh provider sign-in/i)).toBeInTheDocument();

    const reasonInput = screen.getByLabelText(/Non-secret reason/i);
    fireEvent.change(reasonInput, {
      target: { value: "Explicit archived project check" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Publish$/i }));

    await waitFor(() => expect(mutateCalls).toHaveLength(1));
    expect(mutateCalls[0].mutation).toEqual({
      kind: "signInRequest",
      target: TARGET_ID,
      body: {
        provider: "codex",
        reason: "Explicit archived project check",
        project_id: ARCHIVED_PROJECT_ID,
      },
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /authentication refresh project is archived/i,
    );
    expect(reasonInput).toHaveValue("Explicit archived project check");
    expect(terminalOpenCalls).toHaveLength(0);
  });

  it("submits agent-wide sign-in requests without project_id from Agents, Assistance, and HumanHelp entry points when projects[0] is archived", async () => {
    // 1. Agents (RegistryWorkspace) -> Request sign-in
    const regStub = installStubBackend({ projects: [ARCHIVED_PROJECT, ACTIVE_PROJECT] });
    const regView = render(
      <AppProvider>
        <ModalAndStateHost>
          <RegistryWorkspace kind="agents" />
        </ModalAndStateHost>
      </AppProvider>,
    );

    await waitForLoadedProjects(2, ARCHIVED_PROJECT_ID);
    const workerButton = await screen.findByRole("button", { name: /WorkerAgent/i });
    fireEvent.click(workerButton);

    const requestSignInBtn = await screen.findByRole("button", { name: /Request sign-in/i });
    fireEvent.click(requestSignInBtn);

    expect(await screen.findByText(/Request fresh provider sign-in/i)).toBeInTheDocument();
    expect(screen.queryByText(/^Project$/i)).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/Non-secret reason/i), {
      target: { value: "Agents view sign-in refresh" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Publish$/i }));

    await waitFor(() => expect(regStub.mutateCalls).toHaveLength(1));
    await waitFor(() =>
      expect(screen.queryByText(/Request fresh provider sign-in/i)).not.toBeInTheDocument(),
    );
    expect(regStub.mutateCalls[0].mutation).toEqual({
      kind: "signInRequest",
      target: TARGET_ID,
      body: { provider: "copilot", reason: "Agents view sign-in refresh" },
    });
    expect("project_id" in (regStub.mutateCalls[0].mutation.body ?? {})).toBe(false);
    expect(regStub.terminalOpenCalls).toHaveLength(0);
    regView.unmount();

    // 2. AssistanceWorkspace -> Request fresh sign-in (15m)
    const assistStub = installStubBackend({ projects: [ARCHIVED_PROJECT, ACTIVE_PROJECT] });
    const assistView = render(
      <AppProvider>
        <ModalAndStateHost>
          <AssistanceWorkspace />
        </ModalAndStateHost>
      </AppProvider>,
    );

    await waitForLoadedProjects(2, ARCHIVED_PROJECT_ID);
    const assistSignInBtn = await screen.findByRole("button", {
      name: /Request fresh sign-in \(15m\)/i,
    });
    await waitFor(() => expect(assistSignInBtn).toBeEnabled());
    fireEvent.click(assistSignInBtn);

    expect(await screen.findByText(/Request fresh provider sign-in/i)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/Non-secret reason/i), {
      target: { value: "Assistance view sign-in refresh" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Publish$/i }));

    await waitFor(() => expect(assistStub.mutateCalls).toHaveLength(1));
    await waitFor(() =>
      expect(screen.queryByText(/Request fresh provider sign-in/i)).not.toBeInTheDocument(),
    );
    expect(assistStub.mutateCalls[0].mutation.kind).toBe("signInRequest");
    expect(assistStub.mutateCalls[0].mutation.target).toBe(TARGET_ID);
    expect(assistStub.mutateCalls[0].mutation.body).toEqual({
      provider: "copilot",
      reason: "Assistance view sign-in refresh",
    });
    expect("project_id" in (assistStub.mutateCalls[0].mutation.body ?? {})).toBe(false);
    expect(assistStub.terminalOpenCalls).toHaveLength(0);
    assistView.unmount();

    // 3. HumanHelpModal -> Request fresh sign-in
    const helpStub = installStubBackend({ projects: [ARCHIVED_PROJECT, ACTIVE_PROJECT] });
    render(
      <AppProvider>
        <ModalAndStateHost
          humanHelpToOpen={{
            agentId: TARGET_ID,
            agentName: "WorkerAgent",
            provider: "codex",
          }}
        />
      </AppProvider>,
    );

    await waitForLoadedProjects(2, ARCHIVED_PROJECT_ID);
    fireEvent.click(screen.getByRole("button", { name: "Open human help" }));
    fireEvent.click(await screen.findByRole("button", { name: /Request fresh sign-in/i }));

    expect(await screen.findByText(/Request fresh provider sign-in/i)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/Non-secret reason/i), {
      target: { value: "HumanHelp sign-in refresh" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Publish$/i }));

    await waitFor(() => expect(helpStub.mutateCalls).toHaveLength(1));
    await waitFor(() =>
      expect(screen.queryByText(/Request fresh provider sign-in/i)).not.toBeInTheDocument(),
    );
    expect(helpStub.mutateCalls[0].mutation).toEqual({
      kind: "signInRequest",
      target: TARGET_ID,
      body: { provider: "codex", reason: "HumanHelp sign-in refresh" },
    });
    expect("project_id" in (helpStub.mutateCalls[0].mutation.body ?? {})).toBe(false);
    expect(helpStub.terminalOpenCalls).toHaveLength(0);
  });

  it.each([
    {
      label: "empty project list",
      projects: [] as JSONObject[],
      firstProjectId: "",
      initial: undefined as JSONObject | undefined,
      expectedProjectId: "",
    },
    {
      label: "active-first default",
      projects: [ACTIVE_PROJECT, ARCHIVED_PROJECT],
      firstProjectId: ACTIVE_PROJECT_ID,
      initial: undefined as JSONObject | undefined,
      expectedProjectId: ACTIVE_PROJECT_ID,
    },
    {
      label: "archived-first default",
      projects: [ARCHIVED_PROJECT, ACTIVE_PROJECT],
      firstProjectId: ARCHIVED_PROJECT_ID,
      initial: undefined as JSONObject | undefined,
      expectedProjectId: ARCHIVED_PROJECT_ID,
    },
    {
      label: "explicit initial project overrides archived-first default",
      projects: [ARCHIVED_PROJECT, ACTIVE_PROJECT],
      firstProjectId: ARCHIVED_PROJECT_ID,
      initial: { project_id: ACTIVE_PROJECT_ID } as JSONObject,
      expectedProjectId: ACTIVE_PROJECT_ID,
    },
  ])(
    "preserves existing project defaults for taskCreate ($label)",
    async ({ projects, firstProjectId, initial, expectedProjectId }) => {
      const { mutateCalls } = installStubBackend({ projects });

      render(
        <AppProvider>
          <ModalAndStateHost
            editorToOpen={{
              kind: "taskCreate",
              ...(initial ? { initial } : {}),
            }}
          />
        </AppProvider>,
      );

      await waitForLoadedProjects(projects.length, firstProjectId);

      fireEvent.click(screen.getByRole("button", { name: "Open stub editor" }));
      expect(await screen.findByText(/^New task$/i)).toBeInTheDocument();

      const projectSelect = screen.getAllByRole("combobox")[0] as HTMLSelectElement;
      expect(projectSelect.value).toBe(expectedProjectId);

      fireEvent.change(screen.getByPlaceholderText("Enter title"), {
        target: { value: "Verify task project default" },
      });
      fireEvent.click(screen.getByRole("button", { name: /^Publish$/i }));

      await waitFor(() => expect(mutateCalls).toHaveLength(1));
      expect(mutateCalls[0].mutation.kind).toBe("taskCreate");
      expect(mutateCalls[0].mutation.body?.project_id).toBe(expectedProjectId);
    },
  );
});
