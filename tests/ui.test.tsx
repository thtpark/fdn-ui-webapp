import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { PREVIEW_IDS, PreviewCLIEngine } from "../shared/previewData";
import type { CLIFailure, JSONValue, Mutation, ProposalRecord, ReadQuery } from "../shared/types";

interface DraftSaveFailure {
  status: number;
  body?: unknown;
  nonJson?: boolean;
  networkError?: string;
}

interface MockBackend {
  engine: PreviewCLIEngine;
  drafts: Map<string, JSONValue>;
  mutateCalls: Array<{ mutation: Mutation; operationId?: string; draftKey?: string }>;
  proposals: ProposalRecord[];
  mutateDelayMs: number;
  draftSaveFailure: DraftSaveFailure | null;
  draftSaveAttempts: number;
}

function createConnectedMockBackend(): MockBackend {
  const engine = new PreviewCLIEngine();
  const drafts = new Map<string, JSONValue>();
  const mutateCalls: Array<{ mutation: Mutation; operationId?: string; draftKey?: string }> = [];
  const proposals: ProposalRecord[] = [];
  const backend: MockBackend = {
    engine,
    drafts,
    mutateCalls,
    proposals,
    mutateDelayMs: 0,
    draftSaveFailure: null,
    draftSaveAttempts: 0,
  };

  const binding = {
    instance_id: "inst_test",
    agent_id: PREVIEW_IDS.mira,
    device_id: "dev_test",
    generation: 1,
  };
  const snapshot = {
    connected: true,
    preview: false,
    settings: { executable: "/usr/bin/agent-cli", configuration: "" },
    binding,
    actor: {
      raw: { id: PREVIEW_IDS.mira, name: "Mira", mode: "manual", founder: true, active: true, revision: 1 },
      id: PREVIEW_IDS.mira,
      name: "Mira",
      mode: "manual" as const,
      revision: 1,
      founder: true,
      active: true,
    },
    availableCommands: ["project list", "project show", "project create", "project change"],
    unresolvedCount: 0,
  };

  const jsonRes = (status: number, body: unknown) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://127.0.0.1");
      const method = (init?.method ?? "GET").toUpperCase();
      const rawBody = typeof init?.body === "string" && init.body ? JSON.parse(init.body) : {};

      if (url.pathname === "/api/connection" && method === "GET") {
        return jsonRes(200, { ok: true, snapshot });
      }
      if (url.pathname === "/api/subscriptions" && method === "POST") {
        return jsonRes(200, { ok: true });
      }
      if (url.pathname === "/api/proposals" && method === "GET") {
        return jsonRes(200, { ok: true, items: proposals });
      }
      if (url.pathname === "/api/saved-filters" && method === "GET") {
        return jsonRes(200, { ok: true, items: [] });
      }
      if (url.pathname === "/api/chat/conversations" && method === "GET") {
        return jsonRes(200, { ok: true, items: [] });
      }
      if (url.pathname === "/api/chat/providers" && method === "GET") {
        return jsonRes(200, { ok: true, providers: [] });
      }
      if (url.pathname === "/api/drafts" && method === "GET") {
        const key = url.searchParams.get("key") ?? "";
        return jsonRes(200, { ok: true, draft: drafts.get(key) ?? null });
      }
      if (url.pathname === "/api/drafts" && method === "PUT") {
        backend.draftSaveAttempts += 1;
        if (backend.draftSaveFailure) {
          if (backend.draftSaveFailure.networkError) {
            throw new Error(backend.draftSaveFailure.networkError);
          }
          if (backend.draftSaveFailure.nonJson) {
            return {
              ok: false,
              status: backend.draftSaveFailure.status,
              json: async () => {
                throw new SyntaxError("Unexpected end of JSON input");
              },
            };
          }
          return jsonRes(
            backend.draftSaveFailure.status,
            backend.draftSaveFailure.body ?? {
              ok: false,
              error: {
                code: "unavailable",
                message: "Draft storage unavailable",
                retryable: true,
              },
            },
          );
        }
        drafts.set(rawBody.key, rawBody.value);
        return jsonRes(200, { ok: true });
      }
      if (url.pathname === "/api/drafts" && method === "DELETE") {
        const key = url.searchParams.get("key") ?? "";
        drafts.delete(key);
        return jsonRes(200, { ok: true });
      }
      if (url.pathname === "/api/query" && method === "POST") {
        try {
          const response = engine.query(rawBody as ReadQuery);
          return jsonRes(200, { ok: true, response });
        } catch (err) {
          const failure = err as Partial<CLIFailure>;
          return jsonRes(400, {
            ok: false,
            error: {
              code: failure.code ?? "internal",
              message: failure.message ?? "Query failed",
              retryable: failure.retryable ?? false,
            },
          });
        }
      }
      if (url.pathname === "/api/mutate" && method === "POST") {
        const req = rawBody as { mutation: Mutation; operationId?: string; draftKey?: string };
        mutateCalls.push(req);
        if (backend.mutateDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, backend.mutateDelayMs));
        }
        const opId = req.operationId ?? `ui_test_${mutateCalls.length}`;
        try {
          const response = engine.mutate(req.mutation, opId);
          if (req.draftKey) {
            drafts.delete(req.draftKey);
          }
          const proposal: ProposalRecord = {
            id: opId,
            binding,
            settings: snapshot.settings,
            mutation: req.mutation,
            draftKey: req.draftKey,
            createdAt: 1,
            updatedAt: 1,
            state: "accepted",
            result: response.data,
            warnings: response.warnings,
          };
          proposals.unshift(proposal);
          return jsonRes(200, { ok: true, response, proposal, snapshot });
        } catch (err) {
          const failure: CLIFailure = {
            code: (err as Partial<CLIFailure>)?.code ?? "internal",
            message: (err as Partial<CLIFailure>)?.message ?? "Mutation failed",
            retryable: (err as Partial<CLIFailure>)?.retryable ?? false,
          };
          const proposal: ProposalRecord = {
            id: opId,
            binding,
            settings: snapshot.settings,
            mutation: req.mutation,
            draftKey: req.draftKey,
            createdAt: 1,
            updatedAt: 1,
            state: "rejected",
            failure,
            warnings: [],
          };
          proposals.unshift(proposal);
          return jsonRes(400, { ok: false, error: failure, proposal, snapshot });
        }
      }
      return jsonRes(404, { ok: false, error: { code: "not-found", message: `Unhandled ${url.pathname}` } });
    }),
  );

  vi.stubGlobal(
    "WebSocket",
    class {
      close() {}
    },
  );

  return backend;
}

async function openProjectsView() {
  const manageBtn = await screen.findByRole("button", { name: /Manage projects/i });
  fireEvent.click(manageBtn);
  await screen.findByRole("button", { name: /Edit project/i });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Foundation React UI", () => {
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

  it("blocks blank project edit reasons before sending any request", async () => {
    const backend = createConnectedMockBackend();
    render(<App />);
    await openProjectsView();

    fireEvent.click(screen.getByRole("button", { name: "Edit project" }));
    const reasonInput = await screen.findByLabelText(/Non-secret reason/i);
    expect(reasonInput).toHaveAttribute("required");

    // Empty reason sends no request
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/reason is required/i);
    expect(backend.mutateCalls).toHaveLength(0);

    // Whitespace-only reason also sends no request
    fireEvent.change(reasonInput, { target: { value: "   \t\n  " } });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/reason is required/i);
    expect(backend.mutateCalls).toHaveLength(0);
  });

  it("saves a valid project edit once with reason and survives reload with name, description, and archive state", async () => {
    const backend = createConnectedMockBackend();
    backend.mutateDelayMs = 20;
    const { unmount } = render(<App />);
    await openProjectsView();

    fireEvent.click(screen.getByRole("button", { name: "Edit project" }));
    const titleInput = await screen.findByLabelText(/Title \/ Name/i);
    const descInput = screen.getByLabelText(/Description/i);
    const archiveBox = screen.getByLabelText(/Archive this record/i);
    const reasonInput = screen.getByLabelText(/Non-secret reason/i);

    fireEvent.change(titleInput, { target: { value: "Desktop Release Archived" } });
    fireEvent.change(descInput, { target: { value: "Shipped and archived cleanly." } });
    fireEvent.click(archiveBox);
    fireEvent.change(reasonInput, { target: { value: "  Retire completed launch project  " } });

    const publishBtn = screen.getByRole("button", { name: "Publish" });
    fireEvent.click(publishBtn);
    fireEvent.click(publishBtn); // rapid double-click must not submit twice

    await waitFor(() => {
      // The button changes its label to "Publishing..." until the editor closes.
      expect(publishBtn).not.toBeInTheDocument();
    });

    expect(backend.mutateCalls).toHaveLength(1);
    expect(backend.mutateCalls[0].mutation).toEqual({
      kind: "projectChange",
      target: PREVIEW_IDS.project,
      revision: 3,
      body: {
        name: "Desktop Release Archived",
        description: "Shipped and archived cleanly.",
        archived: true,
        reason: "Retire completed launch project",
      },
    });

    // Verify immediate UI reflects updated name, description, archive badge, and incremented rev 4
    expect(screen.getByRole("heading", { level: 1, name: "Desktop Release Archived" })).toBeInTheDocument();
    expect(screen.getAllByText("Shipped and archived cleanly.").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("Archived").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/Rev 4/)).toBeInTheDocument();

    // Simulate full browser reload by unmounting and remounting App against the same backend
    unmount();
    render(<App />);
    await openProjectsView();

    expect(screen.getByRole("heading", { level: 1, name: "Desktop Release Archived" })).toBeInTheDocument();
    expect(screen.getAllByText("Shipped and archived cleanly.").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("Archived").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/Rev 4/)).toBeInTheDocument();
  });

  it("keeps the draft (including archive state and reason) on stale conflict without overwriting newer server data", async () => {
    const backend = createConnectedMockBackend();
    render(<App />);
    await openProjectsView();

    fireEvent.click(screen.getByRole("button", { name: "Edit project" }));
    const titleInput = await screen.findByLabelText(/Title \/ Name/i);
    const descInput = screen.getByLabelText(/Description/i);
    const archiveBox = screen.getByLabelText(/Archive this record/i);
    const reasonInput = screen.getByLabelText(/Non-secret reason/i);

    fireEvent.change(titleInput, { target: { value: "Stale Local Name" } });
    fireEvent.change(descInput, { target: { value: "Stale local description" } });
    fireEvent.click(archiveBox);
    fireEvent.change(reasonInput, { target: { value: "Local draft reason" } });

    // Simulate concurrent server update advancing revision 3 -> 4
    backend.engine.mutate(
      {
        kind: "projectChange",
        target: PREVIEW_IDS.project,
        revision: 3,
        body: {
          name: "Concurrent Server Name",
          description: "Newer server description",
          archived: false,
          reason: "Delegate concurrent edit",
        },
      },
      "ui_concurrent_delegate_01",
    );

    fireEvent.click(screen.getByRole("button", { name: "Publish" }));

    // Conflict alert surfaces, modal stays open, and all draft fields remain intact
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/revision changed/i);
    expect(alert).toHaveTextContent(/draft is saved/i);
    expect((screen.getByLabelText(/Title \/ Name/i) as HTMLInputElement).value).toBe("Stale Local Name");
    expect((screen.getByLabelText(/Description/i) as HTMLTextAreaElement).value).toBe("Stale local description");
    expect((screen.getByLabelText(/Archive this record/i) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText(/Non-secret reason/i) as HTMLInputElement).value).toBe("Local draft reason");

    // Server record was NOT overwritten
    const serverProject = backend.engine.query({ kind: "project", id: PREVIEW_IDS.project }).data as Record<
      string,
      unknown
    >;
    expect(serverProject).toMatchObject({
      name: "Concurrent Server Name",
      description: "Newer server description",
      archived: false,
      revision: 4,
    });

    // Close modal preserving draft -> detail page shows newer server data (Rev 4)
    fireEvent.click(screen.getByRole("button", { name: /Keep draft & close/i }));
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Publish" })).not.toBeInTheDocument();
    });
    expect(screen.getByRole("heading", { level: 1, name: "Concurrent Server Name" })).toBeInTheDocument();
    expect(screen.getAllByText("Newer server description").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/Rev 4/)).toBeInTheDocument();

    // Reopen Edit project -> expected revision is now 4, draft (including archived & reason) is restored,
    // and current server project summary is shown for comparison
    fireEvent.click(screen.getByRole("button", { name: "Edit project" }));
    await screen.findByText(/Restored unpublished private draft/i);
    expect(screen.getByText(/Expected revision: 4/)).toBeInTheDocument();
    expect((screen.getByLabelText(/Title \/ Name/i) as HTMLInputElement).value).toBe("Stale Local Name");
    expect((screen.getByLabelText(/Description/i) as HTMLTextAreaElement).value).toBe("Stale local description");
    expect((screen.getByLabelText(/Archive this record/i) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText(/Non-secret reason/i) as HTMLInputElement).value).toBe("Local draft reason");
    const serverSummary = screen.getByText(/Current server project \(Rev 4\)/i).closest("details");
    expect(serverSummary).not.toBeNull();
    expect(within(serverSummary as HTMLElement).getByText(/Concurrent Server Name/)).toBeInTheDocument();
  });

  it("keeps New project working without a reason field", async () => {
    const backend = createConnectedMockBackend();
    render(<App />);
    await openProjectsView();

    fireEvent.click(screen.getByRole("button", { name: /New project/i }));
    const titleInput = await screen.findByLabelText(/Title \/ Name/i);
    const descInput = screen.getByLabelText(/Description/i);
    expect(screen.queryByLabelText(/Non-secret reason/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Archive this record/i)).not.toBeInTheDocument();

    // Blank name sends no request
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Project name is required/i);
    expect(backend.mutateCalls).toHaveLength(0);

    fireEvent.change(titleInput, { target: { value: "  Fresh Initiative  " } });
    fireEvent.change(descInput, { target: { value: "Brand new project scope." } });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));

    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Publish" })).not.toBeInTheDocument();
    });

    expect(backend.mutateCalls).toHaveLength(1);
    expect(backend.mutateCalls[0].mutation).toEqual({
      kind: "projectCreate",
      body: {
        name: "Fresh Initiative",
        description: "Brand new project scope.",
      },
    });
    expect(screen.getByRole("heading", { level: 1, name: "Fresh Initiative" })).toBeInTheDocument();
    expect(screen.getAllByText("Brand new project scope.").length).toBeGreaterThanOrEqual(1);
  });

  it("surfaces draft save failure after stale conflict, keeps editor open on Keep draft & close, and succeeds on retry", async () => {
    const backend = createConnectedMockBackend();
    render(<App />);
    await openProjectsView();

    fireEvent.click(screen.getByRole("button", { name: "Edit project" }));
    const titleInput = await screen.findByLabelText(/Title \/ Name/i);
    const descInput = screen.getByLabelText(/Description/i);
    const archiveBox = screen.getByLabelText(/Archive this record/i);
    const reasonInput = screen.getByLabelText(/Non-secret reason/i);

    fireEvent.change(titleInput, { target: { value: "Preserved After 503 Name" } });
    fireEvent.change(descInput, { target: { value: "Preserved description across failed draft writes" } });
    fireEvent.click(archiveBox);
    fireEvent.change(reasonInput, { target: { value: "Archive after review" } });

    // Concurrent server edit advances revision 3 -> 4
    backend.engine.mutate(
      {
        kind: "projectChange",
        target: PREVIEW_IDS.project,
        revision: 3,
        body: {
          name: "Newer Server Project",
          description: "Server description stays intact",
          archived: false,
          reason: "Delegate concurrent edit",
        },
      },
      "ui_concurrent_delegate_503_01",
    );

    // Draft storage fails with 503
    backend.draftSaveFailure = {
      status: 503,
      body: {
        ok: false,
        error: {
          code: "unavailable",
          message: "Draft storage temporarily unavailable",
          retryable: true,
        },
      },
    };

    fireEvent.click(screen.getByRole("button", { name: "Publish" }));

    // Conflict and draft save failure both surface; editor must NOT falsely report saved
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/revision changed/i);
    expect(alert).toHaveTextContent(/saving your local draft failed/i);
    expect(alert).toHaveTextContent(/Draft storage temporarily unavailable/i);
    expect(alert).not.toHaveTextContent(/draft is saved/i);
    expect(screen.getByRole("button", { name: "Retry saving draft" })).toBeInTheDocument();
    expect(backend.drafts.size).toBe(0);

    // All edited fields remain intact
    expect((screen.getByLabelText(/Title \/ Name/i) as HTMLInputElement).value).toBe("Preserved After 503 Name");
    expect((screen.getByLabelText(/Description/i) as HTMLTextAreaElement).value).toBe(
      "Preserved description across failed draft writes",
    );
    expect((screen.getByLabelText(/Archive this record/i) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText(/Non-secret reason/i) as HTMLInputElement).value).toBe("Archive after review");

    // Clicking Keep draft & close while storage still returns 503 must keep editor open and retain all fields
    const attemptsBeforeKeep = backend.draftSaveAttempts;
    fireEvent.click(screen.getByRole("button", { name: /Keep draft & close/i }));
    await waitFor(() => {
      expect(backend.draftSaveAttempts).toBeGreaterThan(attemptsBeforeKeep);
    });
    expect(screen.getByRole("button", { name: "Publish" })).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(/saving your local draft failed/i);
    expect(screen.getByRole("alert")).not.toHaveTextContent(/draft is saved/i);
    expect((screen.getByLabelText(/Title \/ Name/i) as HTMLInputElement).value).toBe("Preserved After 503 Name");
    expect((screen.getByLabelText(/Description/i) as HTMLTextAreaElement).value).toBe(
      "Preserved description across failed draft writes",
    );
    expect((screen.getByLabelText(/Archive this record/i) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText(/Non-secret reason/i) as HTMLInputElement).value).toBe("Archive after review");
    expect(backend.drafts.size).toBe(0);

    // Cancel opens discard confirmation; Keep draft & close inside confirmation also refuses to close on 503
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    const confirmCard = (await screen.findByText(/Discard unpublished changes\?/i)).closest(".card") as HTMLElement;
    const attemptsBeforeConfirmKeep = backend.draftSaveAttempts;
    fireEvent.click(within(confirmCard).getByRole("button", { name: /Keep draft & close/i }));
    await waitFor(() => {
      expect(backend.draftSaveAttempts).toBeGreaterThan(attemptsBeforeConfirmKeep);
    });
    expect(screen.getByRole("button", { name: "Publish" })).toBeInTheDocument();
    expect((screen.getByLabelText(/Title \/ Name/i) as HTMLInputElement).value).toBe("Preserved After 503 Name");
    expect((screen.getByLabelText(/Non-secret reason/i) as HTMLInputElement).value).toBe("Archive after review");

    // Newer server record remains completely intact
    expect(backend.engine.query({ kind: "project", id: PREVIEW_IDS.project }).data).toMatchObject({
      name: "Newer Server Project",
      description: "Server description stays intact",
      archived: false,
      revision: 4,
    });

    // Draft storage recovers -> Keep draft & close now saves and closes
    backend.draftSaveFailure = null;
    fireEvent.click(screen.getByRole("button", { name: /Keep draft & close/i }));
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Publish" })).not.toBeInTheDocument();
    });
    expect(backend.drafts.size).toBe(1);

    // Underlying page reflects newer server Rev 4
    expect(screen.getByRole("heading", { level: 1, name: "Newer Server Project" })).toBeInTheDocument();
    expect(screen.getByText(/Rev 4/)).toBeInTheDocument();

    // Reopen Edit project -> expected revision 4 and all edited fields restored
    fireEvent.click(screen.getByRole("button", { name: "Edit project" }));
    await screen.findByText(/Restored unpublished private draft/i);
    expect(screen.getByText(/Expected revision: 4/)).toBeInTheDocument();
    expect((screen.getByLabelText(/Title \/ Name/i) as HTMLInputElement).value).toBe("Preserved After 503 Name");
    expect((screen.getByLabelText(/Description/i) as HTMLTextAreaElement).value).toBe(
      "Preserved description across failed draft writes",
    );
    expect((screen.getByLabelText(/Archive this record/i) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText(/Non-secret reason/i) as HTMLInputElement).value).toBe("Archive after review");

    // Publish succeeds on Rev 4 -> advances to Rev 5 and clears draft
    const publishBtn = screen.getByRole("button", { name: "Publish" });
    fireEvent.click(publishBtn);
    await waitFor(() => {
      expect(publishBtn).not.toBeInTheDocument();
    });
    expect(backend.drafts.size).toBe(0);
    expect(backend.engine.query({ kind: "project", id: PREVIEW_IDS.project }).data).toMatchObject({
      name: "Preserved After 503 Name",
      description: "Preserved description across failed draft writes",
      archived: true,
      revision: 5,
    });
  });

  it("supports in-place Retry saving draft after non-JSON 503 and allows explicit Discard to close", async () => {
    const backend = createConnectedMockBackend();
    render(<App />);
    await openProjectsView();

    fireEvent.click(screen.getByRole("button", { name: "Edit project" }));
    fireEvent.change(await screen.findByLabelText(/Title \/ Name/i), {
      target: { value: "Inline Retry Project" },
    });
    fireEvent.change(screen.getByLabelText(/Description/i), {
      target: { value: "Retry draft write in place" },
    });
    fireEvent.click(screen.getByLabelText(/Archive this record/i));
    fireEvent.change(screen.getByLabelText(/Non-secret reason/i), {
      target: { value: "Inline retry reason" },
    });

    backend.engine.mutate(
      {
        kind: "projectChange",
        target: PREVIEW_IDS.project,
        revision: 3,
        body: {
          name: "Server Rev 4 Inline",
          description: "Server body",
          archived: false,
          reason: "Concurrent edit",
        },
      },
      "ui_concurrent_inline_retry_01",
    );

    // Simulate non-JSON 503 from draft storage
    backend.draftSaveFailure = { status: 503, nonJson: true };
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));

    const retryBtn = await screen.findByRole("button", { name: "Retry saving draft" });
    expect(screen.getByRole("alert")).toHaveTextContent(/HTTP 503/i);
    expect(screen.getByRole("alert")).not.toHaveTextContent(/draft is saved/i);

    // Recover draft storage and retry in place
    backend.draftSaveFailure = null;
    fireEvent.click(retryBtn);

    expect(await screen.findByText("Private draft saved locally.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry saving draft" })).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(/draft is saved/i);
    expect(backend.drafts.size).toBe(1);

    // Close and reopen to confirm persisted draft
    fireEvent.click(screen.getByRole("button", { name: /Keep draft & close/i }));
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Publish" })).not.toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Edit project" }));
    await screen.findByText(/Restored unpublished private draft/i);
    expect((screen.getByLabelText(/Title \/ Name/i) as HTMLInputElement).value).toBe("Inline Retry Project");
    expect((screen.getByLabelText(/Description/i) as HTMLTextAreaElement).value).toBe("Retry draft write in place");
    expect((screen.getByLabelText(/Archive this record/i) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText(/Non-secret reason/i) as HTMLInputElement).value).toBe("Inline retry reason");

    // If storage fails again on Keep draft & close, user can still explicitly Discard to close
    backend.draftSaveFailure = { status: 503, nonJson: true };
    fireEvent.click(screen.getByRole("button", { name: /Keep draft & close/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Could not save your local draft \(HTTP 503\)/i);
    expect(screen.getByRole("button", { name: "Publish" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    const confirmCard = (await screen.findByText(/Discard unpublished changes\?/i)).closest(".card") as HTMLElement;
    fireEvent.click(within(confirmCard).getByRole("button", { name: "Discard" }));
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Publish" })).not.toBeInTheDocument();
    });
    expect(backend.drafts.size).toBe(0);

    // Reopening shows current server Rev 4 record with no restored draft
    fireEvent.click(screen.getByRole("button", { name: "Edit project" }));
    expect((await screen.findByLabelText(/Title \/ Name/i) as HTMLInputElement).value).toBe("Server Rev 4 Inline");
    expect((screen.getByLabelText(/Non-secret reason/i) as HTMLInputElement).value).toBe("");
    expect(screen.queryByText(/Restored unpublished private draft/i)).not.toBeInTheDocument();
  });
});
