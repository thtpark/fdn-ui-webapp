import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PreviewCLIEngine, PREVIEW_IDS } from "../shared/previewData";
import type { ConnectionSnapshot, JSONObject, Mutation, ReadQuery } from "../shared/types";
import { App } from "../src/App";

function createPreviewFetchStub() {
  const engine = new PreviewCLIEngine();
  const drafts = new Map<string, JSONObject>();
  const mutations: Array<{ mutation: Mutation; draftKey?: string }> = [];
  let connected = false;
  let opSeq = 1;

  const makeSnapshot = (): ConnectionSnapshot => {
    const status = engine.query({ kind: "status" }).data as JSONObject;
    const actor = status.agent as JSONObject;
    return {
      connected,
      preview: connected,
      settings: { executable: "/usr/local/bin/agent-cli", configuration: "" },
      availableCommands: connected ? ["note", "project", "agent", "task"] : [],
      unresolvedCount: 0,
      actor: connected
        ? {
            raw: actor,
            id: String(actor.id),
            name: String(actor.name),
            mode: "manual",
            revision: Number(actor.revision),
            founder: true,
            active: true,
          }
        : undefined,
    };
  };

  const jsonResponse = (payload: unknown, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  });

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    const parsedBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};

    if (url === "/api/connection" && method === "GET") {
      return jsonResponse({ ok: true, snapshot: makeSnapshot() });
    }
    if (url === "/api/cli-discovery" && method === "GET") {
      return jsonResponse({ ok: true, candidates: [], recommended: null });
    }
    if (url === "/api/connect" && method === "POST") {
      connected = true;
      return jsonResponse({ ok: true, snapshot: makeSnapshot() });
    }
    if (url === "/api/query" && method === "POST") {
      const response = engine.query(parsedBody as unknown as ReadQuery);
      return jsonResponse({ ok: true, response });
    }
    if (url === "/api/subscriptions" && method === "POST") {
      return jsonResponse({ ok: true });
    }
    if (url === "/api/mutate" && method === "POST") {
      const mutation = parsedBody.mutation as Mutation;
      const draftKey = typeof parsedBody.draftKey === "string" ? parsedBody.draftKey : undefined;
      mutations.push({ mutation, draftKey });
      const opId = `ui_test_op_${opSeq++}`;
      const response = engine.mutate(mutation, opId);
      if (draftKey) drafts.delete(draftKey);
      return jsonResponse({
        ok: true,
        proposal: {
          id: opId,
          state: "accepted",
          result: response.data,
          mutation,
          warnings: response.warnings,
        },
        response,
        snapshot: makeSnapshot(),
      });
    }
    if (url === "/api/proposals" && method === "GET") {
      return jsonResponse({ ok: true, items: [] });
    }
    if (url === "/api/filters" && method === "GET") {
      return jsonResponse({ ok: true, items: [] });
    }
    if (url === "/api/chats" && method === "GET") {
      return jsonResponse({ ok: true, items: [] });
    }
    if (url === "/api/chat/providers" && method === "GET") {
      return jsonResponse({ ok: true, providers: [] });
    }
    if (url.startsWith("/api/drafts/")) {
      const key = decodeURIComponent(url.slice("/api/drafts/".length));
      if (method === "GET") {
        return jsonResponse({ ok: true, draft: drafts.get(key) ?? null });
      }
      if (method === "PUT") {
        drafts.set(key, (parsedBody.data ?? {}) as JSONObject);
        return jsonResponse({ ok: true });
      }
      if (method === "DELETE") {
        drafts.delete(key);
        return jsonResponse({ ok: true });
      }
    }
    return jsonResponse({ ok: false, error: { code: "not-found", message: `Unhandled ${method} ${url}` } }, 404);
  });

  return { engine, drafts, mutations, fetchMock };
}

describe("Foundation React UI", () => {
  afterEach(() => {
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
    vi.stubGlobal(
      "WebSocket",
      class {
        close() {}
      },
    );

    render(<App />);

    expect(screen.getByText("Localhost-only security boundary:")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Launch Preview Mode/i })).toBeInTheDocument();
    expect(screen.getByTestId("sidebar-tasks")).toBeInTheDocument();
    expect(screen.getByTestId("sidebar-messages")).toBeInTheDocument();
    expect(screen.getByTestId("sidebar-agents")).toBeInTheDocument();
    expect(screen.getByTestId("sidebar-library")).toBeInTheDocument();
  });

  it("carries project and agent targets into Shared notes in succession, isolates edits, and defaults untargeted Notes to Company", async () => {
    const stub = createPreviewFetchStub();
    vi.stubGlobal("fetch", stub.fetchMock);
    vi.stubGlobal(
      "WebSocket",
      class {
        close() {}
      },
    );

    render(<App />);

    fireEvent.click(screen.getByRole("button", { name: /Launch Preview Mode/i }));
    await screen.findByRole("button", { name: /Manage projects/i });

    // 1. Open Shared notes from first project (Fieldwork)
    fireEvent.click(screen.getByRole("button", { name: /Manage projects/i }));
    await screen.findByRole("heading", { name: "Fieldwork" });
    fireEvent.click(screen.getByRole("button", { name: /^Shared notes$/i }));

    await waitFor(() => {
      expect(screen.getByTestId("note-heading")).toHaveTextContent("Project: Fieldwork");
    });
    expect((screen.getByTestId("note-target-select") as HTMLSelectElement).value).toBe(
      PREVIEW_IDS.project,
    );
    expect(await screen.findByText(/Coordinate verification with/i)).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: /Latest history \(1\)/i }));
    expect(
      await screen.findByText(/Added deterministic preview guidance for Fieldwork/i),
    ).toBeInTheDocument();

    // Edit Fieldwork note and confirm only Fieldwork is written
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /^Edit notes$/i })).not.toBeDisabled();
    });
    fireEvent.click(screen.getByRole("button", { name: /^Edit notes$/i }));
    expect(screen.getByTestId("note-edit-target")).toHaveTextContent("Project: Fieldwork");
    expect(screen.getByTestId("note-edit-target")).toHaveTextContent(PREVIEW_IDS.project);
    const fieldworkEditor = screen.getByPlaceholderText("Write Markdown content...");
    fireEvent.change(fieldworkEditor, {
      target: { value: "## Fieldwork Project Notes\n\nUpdated specifically for Fieldwork." },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Publish$/i }));

    await waitFor(() => {
      expect(screen.queryByTestId("note-edit-target")).not.toBeInTheDocument();
    });
    expect(await screen.findByText(/Updated specifically for Fieldwork/i)).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: /Latest history \(2\)/i })).toBeInTheDocument();
    expect(stub.mutations[0]).toEqual({
      mutation: {
        kind: "noteSet",
        revision: 2,
        body: {
          scope: "project",
          target_id: PREVIEW_IDS.project,
          content: "## Fieldwork Project Notes\n\nUpdated specifically for Fieldwork.",
        },
      },
      draftKey: `noteEdit:project:${PREVIEW_IDS.project}`,
    });

    // Save an unpublished draft on Fieldwork to verify draft isolation across targets
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /^Edit notes$/i })).not.toBeDisabled();
    });
    fireEvent.click(screen.getByRole("button", { name: /^Edit notes$/i }));
    fireEvent.change(screen.getByPlaceholderText("Write Markdown content..."), {
      target: { value: "UNPUBLISHED FIELDWORK DRAFT" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Keep draft & close/i }));
    await waitFor(() => {
      expect(screen.queryByTestId("note-edit-target")).not.toBeInTheDocument();
    });

    // 2. Open Shared notes from second project (Foundation)
    fireEvent.click(screen.getByTestId("sidebar-tasks"));
    fireEvent.click(await screen.findByRole("button", { name: /Manage projects/i }));
    const projectList = screen.getByPlaceholderText("Search projects...").closest(".split-list")!;
    fireEvent.click(within(projectList as HTMLElement).getByRole("button", { name: /Foundation/i }));
    await screen.findByRole("heading", { name: "Foundation" });
    fireEvent.click(screen.getByRole("button", { name: /^Shared notes$/i }));

    await waitFor(() => {
      expect(screen.getByTestId("note-heading")).toHaveTextContent("Project: Foundation");
    });
    expect((screen.getByTestId("note-target-select") as HTMLSelectElement).value).toBe(
      PREVIEW_IDS.foundationProject,
    );
    expect(
      await screen.findByText(/Track platform reliability, packaging checks, and release verification/i),
    ).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: /Latest history \(1\)/i }));
    expect(await screen.findByText(/Initial Foundation project notes/i)).toBeInTheDocument();

    // Verify Foundation editor targets Foundation and does NOT restore Fieldwork's draft
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /^Edit notes$/i })).not.toBeDisabled();
    });
    fireEvent.click(screen.getByRole("button", { name: /^Edit notes$/i }));
    expect(screen.getByTestId("note-edit-target")).toHaveTextContent("Project: Foundation");
    expect(screen.getByTestId("note-edit-target")).toHaveTextContent(PREVIEW_IDS.foundationProject);
    const foundationTextarea = screen.getByPlaceholderText(
      "Write Markdown content...",
    ) as HTMLTextAreaElement;
    expect(foundationTextarea.value).not.toContain("UNPUBLISHED FIELDWORK DRAFT");
    fireEvent.change(foundationTextarea, {
      target: { value: "## Foundation Project Notes\n\nUpdated specifically for Foundation." },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Publish$/i }));

    await waitFor(() => {
      expect(screen.queryByTestId("note-edit-target")).not.toBeInTheDocument();
    });
    expect(await screen.findByText(/Updated specifically for Foundation/i)).toBeInTheDocument();
    expect(stub.mutations[1]).toEqual({
      mutation: {
        kind: "noteSet",
        revision: 1,
        body: {
          scope: "project",
          target_id: PREVIEW_IDS.foundationProject,
          content: "## Foundation Project Notes\n\nUpdated specifically for Foundation.",
        },
      },
      draftKey: `noteEdit:project:${PREVIEW_IDS.foundationProject}`,
    });

    // Verify Back navigation restores targeted project notes after leaving to Local knowledge
    fireEvent.click(screen.getByRole("button", { name: /Local knowledge/i }));
    await screen.findByText(/Private to this computer/i);
    fireEvent.click(screen.getByRole("button", { name: /^Back$/i }));
    await waitFor(() => {
      expect(screen.getByTestId("note-heading")).toHaveTextContent("Project: Foundation");
    });

    // 3. Open Agent notes from an agent (Atlas)
    fireEvent.click(screen.getByTestId("sidebar-agents"));
    const agentList = (await screen.findByPlaceholderText("Search agents...")).closest(".split-list")!;
    fireEvent.click(within(agentList as HTMLElement).getByRole("button", { name: /Atlas/i }));
    await screen.findByRole("heading", { name: "Atlas" });
    fireEvent.click(screen.getByRole("button", { name: /^Agent notes$/i }));

    await waitFor(() => {
      expect(screen.getByTestId("note-heading")).toHaveTextContent("Agent: Atlas");
    });
    expect((screen.getByTestId("note-target-select") as HTMLSelectElement).value).toBe(
      PREVIEW_IDS.atlas,
    );
    expect(
      await screen.findByText(/Handling verification runs and checklist reviews/i),
    ).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: /Latest history \(1\)/i }));
    expect(
      await screen.findByText(/Recorded Atlas verification responsibilities/i),
    ).toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /^Edit notes$/i })).not.toBeDisabled();
    });
    fireEvent.click(screen.getByRole("button", { name: /^Edit notes$/i }));
    expect(screen.getByTestId("note-edit-target")).toHaveTextContent("Agent: Atlas");
    expect(screen.getByTestId("note-edit-target")).toHaveTextContent(PREVIEW_IDS.atlas);
    fireEvent.change(screen.getByPlaceholderText("Write Markdown content..."), {
      target: { value: "## Atlas's Public Agent Note\n\nUpdated specifically for Atlas." },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Publish$/i }));

    await waitFor(() => {
      expect(screen.queryByTestId("note-edit-target")).not.toBeInTheDocument();
    });
    expect(await screen.findByText(/Updated specifically for Atlas/i)).toBeInTheDocument();
    expect(stub.mutations[2]).toEqual({
      mutation: {
        kind: "noteSet",
        revision: 1,
        body: {
          scope: "agent",
          target_id: PREVIEW_IDS.atlas,
          content: "## Atlas's Public Agent Note\n\nUpdated specifically for Atlas.",
        },
      },
      draftKey: `noteEdit:agent:${PREVIEW_IDS.atlas}`,
    });

    // 4. Untargeted Shared notes still defaults to Company (both via Library -> Files -> Shared notes and Ctrl+6)
    const libSidebar = screen.getByText("On this computer").closest(".split-list")!;
    fireEvent.click(within(libSidebar as HTMLElement).getByRole("button", { name: /^Files/i }));
    await screen.findByText(/Private and shared files/i);
    const libSidebarAfterFiles = screen.getByText("On this computer").closest(".split-list")!;
    fireEvent.click(
      within(libSidebarAfterFiles as HTMLElement).getByRole("button", { name: /Shared notes/i }),
    );

    await waitFor(() => {
      expect(screen.getByTestId("note-heading")).toHaveTextContent("Company Note");
    });
    expect(screen.queryByTestId("note-target-select")).not.toBeInTheDocument();
    expect(
      await screen.findByText(/Every Foundation is independent and retains ownership/i),
    ).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: /Latest history \(2\)/i }));
    expect(await screen.findByText(/Added destructive confirmation reminder/i)).toBeInTheDocument();

    // Also verify Ctrl+6 resets to Company after opening a targeted Agent note
    fireEvent.click(screen.getByTestId("sidebar-agents"));
    await screen.findByRole("heading", { name: "Atlas" });
    fireEvent.click(screen.getByRole("button", { name: /^Agent notes$/i }));
    await waitFor(() => {
      expect(screen.getByTestId("note-heading")).toHaveTextContent("Agent: Atlas");
    });
    fireEvent.keyDown(window, { key: "6", ctrlKey: true });
    await waitFor(() => {
      expect(screen.getByTestId("note-heading")).toHaveTextContent("Company Note");
    });
    expect(screen.queryByTestId("note-target-select")).not.toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /^Edit notes$/i })).not.toBeDisabled();
    });
    fireEvent.click(screen.getByRole("button", { name: /^Edit notes$/i }));
    expect(screen.getByTestId("note-edit-target")).toHaveTextContent("Company Note");
    fireEvent.change(screen.getByPlaceholderText("Write Markdown content..."), {
      target: { value: "## Company Operating Notes\n\nUpdated company-wide note." },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Publish$/i }));

    await waitFor(() => {
      expect(screen.queryByTestId("note-edit-target")).not.toBeInTheDocument();
    });
    expect(stub.mutations[3]).toEqual({
      mutation: {
        kind: "noteSet",
        revision: 3,
        body: {
          scope: "company",
          content: "## Company Operating Notes\n\nUpdated company-wide note.",
        },
      },
      draftKey: "noteEdit:company",
    });

    // 5. Confirm zero cross-scope contamination in the underlying store
    const companyNote = stub.engine.query({ kind: "note", scope: "company" }).data as JSONObject;
    const fieldworkNote = stub.engine.query({
      kind: "note",
      scope: "project",
      id: PREVIEW_IDS.project,
    }).data as JSONObject;
    const foundationNote = stub.engine.query({
      kind: "note",
      scope: "project",
      id: PREVIEW_IDS.foundationProject,
    }).data as JSONObject;
    const atlasNote = stub.engine.query({
      kind: "note",
      scope: "agent",
      id: PREVIEW_IDS.atlas,
    }).data as JSONObject;
    const miraNote = stub.engine.query({
      kind: "note",
      scope: "agent",
      id: PREVIEW_IDS.mira,
    }).data as JSONObject;

    expect(companyNote.revision).toBe(4);
    expect(companyNote.content).toContain("Updated company-wide note.");
    expect(fieldworkNote.revision).toBe(3);
    expect(fieldworkNote.content).toContain("Updated specifically for Fieldwork.");
    expect(foundationNote.revision).toBe(2);
    expect(foundationNote.content).toContain("Updated specifically for Foundation.");
    expect(atlasNote.revision).toBe(2);
    expect(atlasNote.content).toContain("Updated specifically for Atlas.");
    expect(miraNote.revision).toBe(1);
    expect(miraNote.content).toContain("Operating in Manual mode for UI verification.");
  }, 15000);

  it("handles manual scope switching without leaking targets across scopes", async () => {
    const stub = createPreviewFetchStub();
    vi.stubGlobal("fetch", stub.fetchMock);
    vi.stubGlobal(
      "WebSocket",
      class {
        close() {}
      },
    );

    render(<App />);

    fireEvent.click(screen.getByRole("button", { name: /Launch Preview Mode/i }));
    await screen.findByRole("button", { name: /Manage projects/i });

    // Open Library -> Shared notes (untargeted -> Company)
    fireEvent.click(screen.getByTestId("sidebar-library"));
    const libSidebar = (await screen.findByText("On this computer")).closest(".split-list")!;
    fireEvent.click(within(libSidebar as HTMLElement).getByRole("button", { name: /Shared notes/i }));

    await waitFor(() => {
      expect(screen.getByTestId("note-heading")).toHaveTextContent("Company Note");
    });

    // Switch manually to Project, select second project, then switch to Agent and back to Company
    fireEvent.click(screen.getByRole("button", { name: /^Project$/i }));
    await waitFor(() => {
      expect(screen.getByTestId("note-heading")).toHaveTextContent("Project: Fieldwork");
    });
    fireEvent.change(screen.getByTestId("note-target-select"), {
      target: { value: PREVIEW_IDS.foundationProject },
    });
    await waitFor(() => {
      expect(screen.getByTestId("note-heading")).toHaveTextContent("Project: Foundation");
    });

    fireEvent.click(screen.getByRole("button", { name: /^Agent$/i }));
    await waitFor(() => {
      expect(screen.getByTestId("note-heading")).toHaveTextContent("Agent: Mira");
    });
    expect((screen.getByTestId("note-target-select") as HTMLSelectElement).value).toBe(
      PREVIEW_IDS.mira,
    );

    fireEvent.click(screen.getByRole("button", { name: /^Company$/i }));
    await waitFor(() => {
      expect(screen.getByTestId("note-heading")).toHaveTextContent("Company Note");
    });
    expect(screen.queryByTestId("note-target-select")).not.toBeInTheDocument();
  }, 15000);
});
