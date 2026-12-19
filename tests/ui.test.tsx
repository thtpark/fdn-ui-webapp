import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SUPPORTED_TASK_CREATE_FIELDS } from "../shared/commands";
import { App } from "../src/App";

function createConnectedFetchMock(options?: {
  founder?: boolean;
  failFirstCreateUncertain?: boolean;
  denyFirstCreateByWritePolicy?: boolean;
  denySecondCreateByWritePolicy?: boolean;
  rejectSecondCreateWithProposal?: boolean;
}) {
  const founder = options?.founder ?? true;
  const projects = [
    {
      id: "project_11111111111111111111111111111111",
      name: "Alpha Project",
      description: "First project",
      owner_id: "agent_11111111111111111111111111111111",
      delegates: [],
      archived: false,
      revision: 1,
    },
    {
      id: "project_22222222222222222222222222222222",
      name: "Beta Project",
      description: "Second project",
      owner_id: "agent_11111111111111111111111111111111",
      delegates: [],
      archived: false,
      revision: 1,
    },
    {
      id: "project_adhoc",
      name: "Adhoc",
      description: "Standalone tasks",
      owner_id: "agent_11111111111111111111111111111111",
      delegates: [],
      archived: false,
      revision: 1,
    },
  ];
  const actor = {
    id: founder ? "agent_11111111111111111111111111111111" : "agent_33333333333333333333333333333333",
    name: founder ? "Founder" : "Worker",
    mode: "manual" as const,
    revision: 1,
    founder,
    active: true,
    raw: {},
  };
  const snapshot = {
    connected: true,
    preview: false,
    settings: { executable: "/usr/bin/agent-cli", configuration: "" },
    binding: {
      instance_id: "inst_test",
      agent_id: actor.id,
      device_id: actor.id,
      generation: 1,
    },
    actor,
    availableCommands: ["task create", "task list", "task show"],
    unresolvedCount: 0,
  };
  const tasks: Array<Record<string, unknown>> = [];
  const ops = new Map<string, { fingerprint: string; task: Record<string, unknown> }>();
  const drafts = new Map<string, unknown>();
  const mutateCalls: Array<{ operationId?: string; mutation: { kind: string; body?: Record<string, unknown> } }> = [];
  let createAttempts = 0;

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const respond = (payload: unknown, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => payload,
    });

    if (url === "/api/connection") return respond({ ok: true, snapshot });
    if (url === "/api/subscriptions") return respond({ ok: true });
    if (url === "/api/proposals") return respond({ ok: true, items: [] });
    if (url === "/api/saved-filters") return respond({ ok: true, items: [] });
    if (url === "/api/chat/conversations") return respond({ ok: true, items: [] });
    if (url === "/api/chat/providers") return respond({ ok: true, providers: [] });
    if (url.startsWith("/api/drafts")) {
      const method = init?.method ?? "GET";
      if (method === "PUT") {
        drafts.set(String(body.key ?? ""), body.value);
        return respond({ ok: true });
      }
      if (method === "DELETE") {
        const key = new URL(url, "http://127.0.0.1").searchParams.get("key") ?? "";
        drafts.delete(key);
        return respond({ ok: true });
      }
      const key = new URL(url, "http://127.0.0.1").searchParams.get("key") ?? "";
      return respond({ ok: true, draft: drafts.get(key) ?? null });
    }

    if (url === "/api/query") {
      const kind = String(body.kind ?? "");
      if (kind === "projects") return respond({ ok: true, response: { data: { items: projects }, warnings: [] } });
      if (kind === "agents") {
        return respond({
          ok: true,
          response: {
            data: {
              items: [
                { id: "agent_11111111111111111111111111111111", name: "Founder", mode: "manual" },
                { id: "agent_33333333333333333333333333333333", name: "Worker", mode: "ai" },
              ],
            },
            warnings: [],
          },
        });
      }
      if (kind === "tasks") {
        const filtered = body.project ? tasks.filter((t) => t.project_id === body.project) : tasks;
        return respond({ ok: true, response: { data: { items: filtered }, warnings: [] } });
      }
      if (kind === "task") {
        const found = tasks.find((t) => t.id === body.id) ?? null;
        return respond({ ok: true, response: { data: found, warnings: [] } });
      }
      if (kind === "taskSummary") {
        return respond({
          ok: true,
          response: { data: { backlog: tasks.length, todo: 0, in_progress: 0, awaiting_verification: 0, done: 0 }, warnings: [] },
        });
      }
      return respond({ ok: true, response: { data: { items: [] }, warnings: [] } });
    }

    if (url === "/api/mutate") {
      const mutation = body.mutation as { kind: string; body?: Record<string, unknown> };
      const operationId = typeof body.operationId === "string" ? body.operationId : undefined;
      mutateCalls.push({ operationId, mutation });
      if (mutation.kind === "taskCreate") {
        createAttempts += 1;
        if (options?.denyFirstCreateByWritePolicy && createAttempts === 1) {
          return respond(
            {
              ok: false,
              error: {
                code: "permission-denied",
                message: "Publishing requires authoritative Manual mode. Switch to Manual mode first.",
                retryable: false,
              },
            },
            403,
          );
        }
        if (options?.denySecondCreateByWritePolicy && createAttempts === 2) {
          return respond(
            {
              ok: false,
              error: {
                code: "permission-denied",
                message: "Publishing requires authoritative Manual mode. Switch to Manual mode first.",
                retryable: false,
              },
            },
            403,
          );
        }
        if (options?.rejectSecondCreateWithProposal && createAttempts === 2) {
          return respond(
            {
              ok: false,
              error: {
                code: "permission-denied",
                message: "Actor authorization temporarily denied.",
                retryable: false,
              },
              proposal: { id: operationId ?? "ui_denied", state: "rejected" },
              snapshot,
            },
            400,
          );
        }
        const payload = mutation.body ?? {};
        for (const k of Object.keys(payload)) {
          if (!SUPPORTED_TASK_CREATE_FIELDS.has(k)) {
            return respond(
              {
                ok: false,
                error: { code: "invalid", message: "invalid JSON or unknown fields", retryable: false },
                proposal: { id: operationId ?? "ui_bad", state: "rejected" },
                snapshot,
              },
              400,
            );
          }
        }
        const opKey = operationId ?? `ui_srv_${createAttempts}`;
        const fp = JSON.stringify(payload);
        let task: Record<string, unknown>;
        const existing = ops.get(opKey);
        if (existing) {
          if (existing.fingerprint !== fp) {
            return respond(
              {
                ok: false,
                error: { code: "conflict", message: "operation_id conflict", retryable: false },
                proposal: { id: opKey, state: "rejected" },
                snapshot,
              },
              400,
            );
          }
          task = existing.task;
        } else {
          task = {
            id: `task_${String(tasks.length + 1).padStart(32, "0")}`,
            project_id: payload.project_id,
            title: payload.title,
            description: payload.description ?? "",
            acceptance_criteria: payload.acceptance_criteria ?? "",
            priority: payload.priority ?? 2,
            importance: 2,
            status: payload.project_id === "project_adhoc" ? "todo" : "draft",
            assignee_id: payload.project_id === "project_adhoc" ? actor.id : "",
            provider: payload.provider ?? "",
            model: payload.model ?? "",
            revision: 1,
            spec_generation: 1,
            result_generation: 0,
            updated_at: 1797568000,
            created_at: 1797568000,
          };
          tasks.push(task);
          ops.set(opKey, { fingerprint: fp, task });
        }

        // Simulate server committing the task while CLI/transport returned an uncertain timeout on attempt 1
        if (options?.failFirstCreateUncertain && createAttempts === 1) {
          return respond(
            {
              ok: false,
              error: { code: "unavailable", message: "CLI command timed out.", retryable: true },
              proposal: { id: opKey, state: "uncertain" },
              snapshot,
            },
            400,
          );
        }

        const draftKey = typeof body.draftKey === "string" ? body.draftKey : undefined;
        if (draftKey) drafts.delete(draftKey);
        return respond({
          ok: true,
          response: { data: task, operation_id: opKey, warnings: [] },
          proposal: { id: opKey, state: "accepted", result: task },
          snapshot,
        });
      }
      return respond({ ok: true, response: { data: { ok: true }, warnings: [] }, proposal: { id: operationId ?? "ui_ok", state: "accepted" }, snapshot });
    }

    return respond({ ok: true });
  });

  return { fetchMock, mutateCalls, tasks };
}

describe("Foundation React UI", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("renders Connection workspace with localhost-only boundary and Preview Mode button", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          snapshot: {
            connected: false,
            preview: false,
            settings: { executable: "/usr/local/bin/agent-cli", configuration: "" },
            availableCommands: [],
            unresolvedCount: 0,
          },
        }),
      })),
    );
    vi.stubGlobal("WebSocket", class {
      close() {}
    });

    render(<App />);

    expect(screen.getByText("Localhost-only security boundary:")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Launch Preview Mode/i })).toBeInTheDocument();
    expect(screen.getByTestId("sidebar-tasks")).toBeInTheDocument();
    expect(screen.getByTestId("sidebar-messages")).toBeInTheDocument();
    expect(screen.getByTestId("sidebar-agents")).toBeInTheDocument();
    expect(screen.getByTestId("sidebar-library")).toBeInTheDocument();
  });

  it("submits New task with only supported create fields, omits Assignee/Status inputs, and shows created draft task after reload", async () => {
    const { fetchMock, mutateCalls, tasks } = createConnectedFetchMock({ founder: true });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", class {
      close() {}
    });

    const firstRender = render(<App />);
    const newTaskBtn = await screen.findByRole("button", { name: /New task/i });
    fireEvent.click(newTaskBtn);

    // Must not render unsupported Assignee or Status controls
    expect(screen.queryByLabelText("Assignee")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Status")).not.toBeInTheDocument();
    expect(screen.getByTestId("task-create-initial-state-note")).toHaveTextContent(
      /Draft.*unassigned.*Assign.*Status/i,
    );

    // Selecting Adhoc explains Adhoc initial state accurately
    const projectSelect = screen.getByLabelText("Project");
    fireEvent.change(projectSelect, { target: { value: "project_adhoc" } });
    expect(screen.getByTestId("task-create-initial-state-note")).toHaveTextContent(
      /Adhoc tasks start in To Do and are assigned to you automatically/i,
    );

    // Choose Beta Project, fill title, description, criteria, priority 1
    fireEvent.change(projectSelect, { target: { value: "project_22222222222222222222222222222222" } });
    fireEvent.change(screen.getByLabelText("Title / Name"), {
      target: { value: "Create valid task from web UI" },
    });
    fireEvent.change(screen.getByLabelText("Description"), {
      target: { value: "Submit supported create fields only." },
    });
    fireEvent.change(screen.getByLabelText("Acceptance criteria"), {
      target: { value: "Strict CLI decoding succeeds and reload shows task." },
    });

    // Reject priority 5 before calling API
    const priorityInput = screen.getByLabelText("Priority (1 highest - 4 lowest)");
    expect(priorityInput).toHaveAttribute("min", "1");
    expect(priorityInput).toHaveAttribute("max", "4");
    fireEvent.change(priorityInput, { target: { value: "5" } });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    expect(await screen.findByText(/Priority must be a whole number from 1/i)).toBeInTheDocument();
    expect(mutateCalls).toHaveLength(0);

    // Valid priority 1 submits cleanly with Worker default (no forced provider/model)
    fireEvent.change(priorityInput, { target: { value: "1" } });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));

    await waitFor(() => {
      expect(mutateCalls).toHaveLength(1);
    });
    const call = mutateCalls[0];
    expect(call.operationId).toMatch(/^ui_/);
    expect(call.mutation.kind).toBe("taskCreate");
    expect(call.mutation.body).toEqual({
      project_id: "project_22222222222222222222222222222222",
      title: "Create valid task from web UI",
      description: "Submit supported create fields only.",
      acceptance_criteria: "Strict CLI decoding succeeds and reload shows task.",
      priority: 1,
    });
    expect("assignee_id" in (call.mutation.body ?? {})).toBe(false);
    expect("status" in (call.mutation.body ?? {})).toBe(false);
    expect("provider" in (call.mutation.body ?? {})).toBe(false);
    expect("model" in (call.mutation.body ?? {})).toBe(false);

    // Created draft task is selected and shows Unassigned + Assign/Status controls
    expect(await screen.findByRole("heading", { name: "Create valid task from web UI" })).toBeInTheDocument();
    expect(screen.getByText("Unassigned")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Assign" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Status" })).toBeInTheDocument();
    expect(tasks).toHaveLength(1);

    // Simulate reload by unmounting and remounting against the same backend state
    firstRender.unmount();
    render(<App />);
    expect(await screen.findByRole("heading", { name: "Create valid task from web UI" })).toBeInTheDocument();
    expect(screen.getByText("Submit supported create fields only.")).toBeInTheDocument();
    expect(screen.getByText("Strict CLI decoding succeeds and reload shows task.")).toBeInTheDocument();
  });

  it("reuses the exact operation ID on retry after an uncertain failure so no duplicate task is created", async () => {
    const { fetchMock, mutateCalls, tasks } = createConnectedFetchMock({
      founder: true,
      failFirstCreateUncertain: true,
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", class {
      close() {}
    });

    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: /New task/i }));

    fireEvent.change(screen.getByLabelText("Title / Name"), {
      target: { value: "Idempotent retry task" },
    });
    fireEvent.change(screen.getByLabelText("Description"), {
      target: { value: "Retry must not duplicate." },
    });
    fireEvent.change(screen.getByLabelText("Acceptance criteria"), {
      target: { value: "Only one task exists after retry." },
    });
    fireEvent.change(screen.getByLabelText("Priority (1 highest - 4 lowest)"), {
      target: { value: "2" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Publish" }));

    // Modal remains open with Retry publish button and same operation ID notice
    const retryBtn = await screen.findByRole("button", { name: "Retry publish" });
    expect(screen.getAllByText(/CLI command timed out/i).length).toBeGreaterThanOrEqual(1);
    expect(mutateCalls).toHaveLength(1);
    const firstOpId = mutateCalls[0].operationId;
    expect(firstOpId).toMatch(/^ui_/);
    expect(tasks).toHaveLength(1);

    fireEvent.click(retryBtn);

    await waitFor(() => {
      expect(mutateCalls).toHaveLength(2);
    });
    expect(mutateCalls[1].operationId).toBe(firstOpId);
    expect(mutateCalls[1].mutation).toEqual(mutateCalls[0].mutation);
    expect(tasks).toHaveLength(1);
    expect(await screen.findByRole("heading", { name: "Idempotent retry task" })).toBeInTheDocument();
  });

  it("omits provider/model overrides for non-authority actors creating a task", async () => {
    const { fetchMock, mutateCalls } = createConnectedFetchMock({ founder: false });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", class {
      close() {}
    });

    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: /New task/i }));

    expect(screen.queryByLabelText("Provider")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Authenticated Model Choice")).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Title / Name"), {
      target: { value: "Non-authority task" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));

    await waitFor(() => {
      expect(mutateCalls).toHaveLength(1);
    });
    expect(mutateCalls[0].mutation.body).toEqual({
      project_id: "project_11111111111111111111111111111111",
      title: "Non-authority task",
      description: "",
      acceptance_criteria: "",
      priority: 2,
    });
  });

  it("restores persisted uncertain operation ID across reload so reopening New task replays without duplicating", async () => {
    const { fetchMock, mutateCalls, tasks } = createConnectedFetchMock({
      founder: true,
      failFirstCreateUncertain: true,
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", class {
      close() {}
    });

    const firstMount = render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: /New task/i }));

    fireEvent.change(screen.getByLabelText("Project"), {
      target: { value: "project_22222222222222222222222222222222" },
    });
    fireEvent.change(screen.getByLabelText("Title / Name"), {
      target: { value: "Reloaded uncertain retry task" },
    });
    fireEvent.change(screen.getByLabelText("Description"), {
      target: { value: "Persisted across reload." },
    });
    fireEvent.change(screen.getByLabelText("Acceptance criteria"), {
      target: { value: "Still only one task after reload retry." },
    });
    fireEvent.change(screen.getByLabelText("Priority (1 highest - 4 lowest)"), {
      target: { value: "1" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    await screen.findByRole("button", { name: "Retry publish" });
    expect(mutateCalls).toHaveLength(1);
    const originalOpId = mutateCalls[0].operationId;
    expect(tasks).toHaveLength(1);

    // Simulate full browser reload before retrying
    firstMount.unmount();
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: /New task/i }));

    const retryAfterReload = await screen.findByRole("button", { name: "Retry publish" });
    fireEvent.click(retryAfterReload);

    await waitFor(() => {
      expect(mutateCalls).toHaveLength(2);
    });
    expect(mutateCalls[1].operationId).toBe(originalOpId);
    expect(mutateCalls[1].mutation).toEqual(mutateCalls[0].mutation);
    expect(tasks).toHaveLength(1);
  });

  it("preserves original operation ID when a retry after timeout is denied by write policy so a later unchanged publish creates no duplicate", async () => {
    const { fetchMock, mutateCalls, tasks } = createConnectedFetchMock({
      founder: true,
      failFirstCreateUncertain: true,
      denySecondCreateByWritePolicy: true,
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", class {
      close() {}
    });

    const firstMount = render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: /New task/i }));

    fireEvent.change(screen.getByLabelText("Title / Name"), {
      target: { value: "Policy-denied retry task" },
    });
    fireEvent.change(screen.getByLabelText("Description"), {
      target: { value: "Keep original op ID across write-policy denial." },
    });
    fireEvent.change(screen.getByLabelText("Acceptance criteria"), {
      target: { value: "Exactly one task exists after policy recovery." },
    });
    fireEvent.change(screen.getByLabelText("Priority (1 highest - 4 lowest)"), {
      target: { value: "2" },
    });

    // Attempt 1: committed on server, response timed out (uncertain)
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    const retryAfterTimeout = await screen.findByRole("button", { name: "Retry publish" });
    expect(mutateCalls).toHaveLength(1);
    const originalOpId = mutateCalls[0].operationId;
    expect(originalOpId).toMatch(/^ui_/);
    expect(tasks).toHaveLength(1);

    // Attempt 2: retry blocked by write policy (403 permission-denied, no proposal)
    fireEvent.click(retryAfterTimeout);
    await waitFor(() => {
      expect(mutateCalls).toHaveLength(2);
    });
    expect(mutateCalls[1].operationId).toBe(originalOpId);
    expect(
      (await screen.findAllByText(/Publishing requires authoritative Manual mode/i)).length,
    ).toBeGreaterThanOrEqual(1);
    // Original operation ID and Retry publish state must remain intact
    expect(screen.getByRole("button", { name: "Retry publish" })).toBeInTheDocument();
    expect(screen.getByText(originalOpId!)).toBeInTheDocument();

    // Attempt 3: write policy allows publish again; unchanged submit replays original operation ID
    fireEvent.click(screen.getByRole("button", { name: "Retry publish" }));
    await waitFor(() => {
      expect(mutateCalls).toHaveLength(3);
    });
    expect(mutateCalls[2].operationId).toBe(originalOpId);
    expect(mutateCalls[2].mutation).toEqual(mutateCalls[0].mutation);
    expect(tasks).toHaveLength(1);
    expect(await screen.findByRole("heading", { name: "Policy-denied retry task" })).toBeInTheDocument();

    // Reload still shows the single created task
    firstMount.unmount();
    render(<App />);
    expect(await screen.findByRole("heading", { name: "Policy-denied retry task" })).toBeInTheDocument();
    expect(tasks).toHaveLength(1);
  });

  it("preserves original operation ID across reload after a write-policy denial and across rejected retry responses", async () => {
    const { fetchMock, mutateCalls, tasks } = createConnectedFetchMock({
      founder: true,
      failFirstCreateUncertain: true,
      rejectSecondCreateWithProposal: true,
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", class {
      close() {}
    });

    const firstMount = render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: /New task/i }));

    fireEvent.change(screen.getByLabelText("Title / Name"), {
      target: { value: "Rejected retry reload task" },
    });
    fireEvent.change(screen.getByLabelText("Description"), {
      target: { value: "Retain original op ID even across proposal rejection and reload." },
    });
    fireEvent.change(screen.getByLabelText("Acceptance criteria"), {
      target: { value: "No duplicate task after reload and retry." },
    });

    // Attempt 1: committed on server, timed out
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    await screen.findByRole("button", { name: "Retry publish" });
    const originalOpId = mutateCalls[0].operationId;
    expect(tasks).toHaveLength(1);

    // Attempt 2: retry rejected without resolving attempt 1
    fireEvent.click(screen.getByRole("button", { name: "Retry publish" }));
    await waitFor(() => {
      expect(mutateCalls).toHaveLength(2);
    });
    expect(mutateCalls[1].operationId).toBe(originalOpId);
    expect(screen.getByRole("button", { name: "Retry publish" })).toBeInTheDocument();

    // Reload before Attempt 3
    firstMount.unmount();
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: /New task/i }));

    const retryAfterReload = await screen.findByRole("button", { name: "Retry publish" });
    fireEvent.click(retryAfterReload);
    await waitFor(() => {
      expect(mutateCalls).toHaveLength(3);
    });
    expect(mutateCalls[2].operationId).toBe(originalOpId);
    expect(mutateCalls[2].mutation).toEqual(mutateCalls[0].mutation);
    expect(tasks).toHaveLength(1);
  });

  it("does not mark a fresh first-attempt write-policy denial as an uncertain retry", async () => {
    const { fetchMock, mutateCalls, tasks } = createConnectedFetchMock({
      founder: true,
      denyFirstCreateByWritePolicy: true,
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", class {
      close() {}
    });

    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: /New task/i }));
    fireEvent.change(screen.getByLabelText("Title / Name"), {
      target: { value: "First attempt denied task" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    expect(
      (await screen.findAllByText(/Publishing requires authoritative Manual mode/i)).length,
    ).toBeGreaterThanOrEqual(1);
    expect(mutateCalls).toHaveLength(1);
    expect(tasks).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Retry publish" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Publish" })).toBeInTheDocument();
  });
});
