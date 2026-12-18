import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function createConnectedPublicationHarness(options?: {
  denyCreateError?: { status: number; code: string; message: string };
}) {
  const actor = {
    raw: {},
    id: "agent_11111111111111111111111111111111",
    name: "Mira",
    mode: "manual",
    revision: 2,
    founder: true,
    active: true,
  };
  const projects = [
    {
      id: "project_44444444444444444444444444444444",
      name: "Fieldwork",
      archived: false,
      owner_id: actor.id,
      delegates: [actor.id],
      revision: 1,
    },
    {
      id: "project_foundation",
      name: "Foundation",
      archived: false,
      owner_id: actor.id,
      delegates: [],
      revision: 1,
    },
    {
      id: "project_99999999999999999999999999999999",
      name: "Legacy Archived",
      archived: true,
      owner_id: actor.id,
      delegates: [],
      revision: 2,
    },
  ];
  const publications: Array<Record<string, unknown>> = [];
  const drafts = new Map<string, unknown>();
  const mutateCalls: Array<{
    mutation: { kind: string; body?: Record<string, unknown> };
    operationId?: string;
    draftKey?: string;
  }> = [];
  let pubSeq = 1;
  let denyCreateError = options?.denyCreateError;

  const snapshot = {
    connected: true,
    preview: false,
    settings: { executable: "/usr/bin/agent-cli", configuration: "" },
    availableCommands: [],
    unresolvedCount: 0,
    actor,
  };

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;

    const jsonRes = (status: number, payload: unknown) => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => payload,
    });

    if (url === "/api/connection" && method === "GET") {
      return jsonRes(200, { ok: true, snapshot });
    }
    if (url === "/api/proposals" && method === "GET") {
      return jsonRes(200, { ok: true, items: [] });
    }
    if (url === "/api/saved-filters" && method === "GET") {
      return jsonRes(200, { ok: true, items: [] });
    }
    if (url === "/api/chat/conversations" && method === "GET") {
      return jsonRes(200, { ok: true, items: [] });
    }
    if (url === "/api/chat/providers" && method === "GET") {
      return jsonRes(200, { ok: true, providers: [] });
    }
    if (url === "/api/subscriptions" && method === "POST") {
      return jsonRes(200, { ok: true });
    }
    if (url.startsWith("/api/drafts")) {
      const parsed = new URL(url, "http://127.0.0.1");
      const key = parsed.searchParams.get("key") ?? "";
      if (method === "GET") {
        return jsonRes(200, { ok: true, draft: drafts.get(key) ?? null });
      }
      if (method === "PUT") {
        drafts.set(body.key, body.value);
        return jsonRes(200, { ok: true });
      }
      if (method === "DELETE") {
        drafts.delete(key);
        return jsonRes(200, { ok: true });
      }
    }
    if (url === "/api/query" && method === "POST") {
      const q = body as { kind: string; publication_kind?: string; archived?: boolean };
      if (q.kind === "projects") {
        return jsonRes(200, { ok: true, response: { data: { items: projects }, warnings: [] } });
      }
      if (q.kind === "agents") {
        return jsonRes(200, {
          ok: true,
          response: { data: { items: [{ id: actor.id, name: actor.name, mode: actor.mode }] }, warnings: [] },
        });
      }
      if (q.kind === "publications") {
        const filtered = publications.filter((p) => {
          if (!q.archived && p.archived) return false;
          if (q.publication_kind && p.kind !== q.publication_kind) return false;
          return true;
        });
        return jsonRes(200, { ok: true, response: { data: { items: filtered }, warnings: [] } });
      }
      return jsonRes(200, { ok: true, response: { data: { items: [] }, warnings: [] } });
    }
    if (url === "/api/mutate" && method === "POST") {
      mutateCalls.push(body);
      if (body.mutation.kind === "publicationCreate" && denyCreateError) {
        return jsonRes(denyCreateError.status, {
          ok: false,
          error: {
            code: denyCreateError.code,
            message: denyCreateError.message,
            retryable: false,
          },
        });
      }
      if (body.mutation.kind === "publicationCreate") {
        const reqBody = body.mutation.body as Record<string, unknown>;
        const id = `publication_${String(pubSeq++).padStart(32, "0")}`;
        const created: Record<string, unknown> = {
          id,
          version_id: `publication_version_${String(pubSeq).padStart(32, "0")}`,
          kind: reqBody.kind,
          scope: reqBody.scope,
          ...(reqBody.target_id ? { target_id: reqBody.target_id } : {}),
          title: reqBody.title,
          body: reqBody.body,
          attachments: [],
          created_by: actor.id,
          updated_by: actor.id,
          revision: 1,
          archived: false,
          allow_project_edits: false,
          created_at: 1797619000,
          updated_at: 1797619000,
        };
        publications.unshift(created);
        if (body.draftKey) {
          drafts.delete(body.draftKey);
        }
        return jsonRes(200, {
          ok: true,
          response: { data: created, operation_id: body.operationId ?? "op_1", warnings: [] },
          proposal: { id: body.operationId ?? "op_1", state: "accepted", result: created },
          snapshot,
        });
      }
      return jsonRes(200, {
        ok: true,
        response: { data: {}, warnings: [] },
        proposal: { id: "op_other", state: "accepted", result: {} },
        snapshot,
      });
    }
    return jsonRes(404, { ok: false, error: { code: "not-found", message: `Unhandled ${url}` } });
  });

  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("WebSocket", class {
    close() {}
  });

  return {
    mutateCalls,
    publications,
    drafts,
    setDenyCreateError: (next?: { status: number; code: string; message: string }) => {
      denyCreateError = next;
    },
  };
}

async function openNewPublicationModal() {
  render(<App />);
  const libraryBtn = await screen.findByTestId("sidebar-library");
  fireEvent.click(libraryBtn);
  const pubTab = await screen.findByRole("button", { name: /Publications/i });
  fireEvent.click(pubTab);
  const newBtn = await screen.findByRole("button", { name: /New publication/i });
  await waitFor(() => expect(newBtn).not.toBeDisabled());
  fireEvent.click(newBtn);
  await screen.findByText(/New publication \(Diary \/ Skill \/ Idea\)/i);
}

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

  it("offers eligible projects, blocks missing selection, creates once in the selected project, and verifies readback", async () => {
    const harness = createConnectedPublicationHarness();
    await openNewPublicationModal();

    const titleInput = screen.getByLabelText(/Title \/ Name/i) as HTMLInputElement;
    const scopeSelect = screen.getByLabelText(/^Scope$/i) as HTMLSelectElement;
    const kindSelect = screen.getByLabelText(/^Kind$/i) as HTMLSelectElement;
    const bodyTextarea = screen.getByLabelText(/Markdown content/i) as HTMLTextAreaElement;

    // Default company scope has no project selector
    expect(scopeSelect.value).toBe("company");
    expect(screen.queryByLabelText(/Target project/i)).not.toBeInTheDocument();

    fireEvent.change(kindSelect, { target: { value: "skill" } });
    fireEvent.change(scopeSelect, { target: { value: "project" } });

    const projectSelect = (await screen.findByLabelText(/Target project/i)) as HTMLSelectElement;
    const optionTexts = within(projectSelect)
      .getAllByRole("option")
      .map((o) => o.textContent);
    expect(optionTexts).toEqual(["Select a project...", "Fieldwork", "Foundation"]);
    expect(optionTexts).not.toContain("Legacy Archived");
    expect(projectSelect.value).toBe("");

    fireEvent.change(titleInput, { target: { value: "Scoped release playbook" } });
    fireEvent.change(bodyTextarea, {
      target: { value: "Verify target_id and Markdown readback." },
    });

    // Missing project selection is blocked locally with zero /api/mutate calls
    const publishBtn = screen.getByRole("button", { name: /^Publish$/i });
    fireEvent.click(publishBtn);
    expect(
      await screen.findByText(/Select an eligible project before creating a project publication/i),
    ).toBeInTheDocument();
    expect(harness.mutateCalls).toHaveLength(0);
    expect(titleInput.value).toBe("Scoped release playbook");
    expect(bodyTextarea.value).toBe("Verify target_id and Markdown readback.");

    // Select an eligible project and double-click Publish -> strictly one creation
    fireEvent.change(projectSelect, {
      target: { value: "project_44444444444444444444444444444444" },
    });
    fireEvent.click(publishBtn);
    fireEvent.click(publishBtn);

    await waitFor(() =>
      expect(screen.queryByText(/New publication \(Diary \/ Skill \/ Idea\)/i)).not.toBeInTheDocument(),
    );

    expect(harness.mutateCalls).toHaveLength(1);
    expect(harness.mutateCalls[0].mutation).toEqual({
      kind: "publicationCreate",
      body: {
        kind: "skill",
        scope: "project",
        target_id: "project_44444444444444444444444444444444",
        title: "Scoped release playbook",
        body: "Verify target_id and Markdown readback.",
        attachment_ids: [],
      },
    });
    expect(harness.mutateCalls[0].operationId).toMatch(/^ui_/);

    // Verify target label and Markdown content on readback
    expect(await screen.findByText("Scoped release playbook")).toBeInTheDocument();
    expect(screen.getByText("Fieldwork")).toBeInTheDocument();
    expect(screen.getByText("Verify target_id and Markdown readback.")).toBeInTheDocument();
  });

  it("clears the project target when switching back to company scope and omits target_id on submit", async () => {
    const harness = createConnectedPublicationHarness();
    await openNewPublicationModal();

    const scopeSelect = screen.getByLabelText(/^Scope$/i) as HTMLSelectElement;
    fireEvent.change(scopeSelect, { target: { value: "project" } });
    const projectSelect = (await screen.findByLabelText(/Target project/i)) as HTMLSelectElement;
    fireEvent.change(projectSelect, { target: { value: "project_foundation" } });
    expect(projectSelect.value).toBe("project_foundation");

    // Switch back to company: project selector hides and target clears
    fireEvent.change(scopeSelect, { target: { value: "company" } });
    expect(screen.queryByLabelText(/Target project/i)).not.toBeInTheDocument();

    // Switching back to project confirms the earlier target was cleared
    fireEvent.change(scopeSelect, { target: { value: "project" } });
    const reopenedProjectSelect = (await screen.findByLabelText(
      /Target project/i,
    )) as HTMLSelectElement;
    expect(reopenedProjectSelect.value).toBe("");

    // Switch back to company and submit -> target_id must be omitted
    fireEvent.change(scopeSelect, { target: { value: "company" } });
    fireEvent.change(screen.getByLabelText(/Title \/ Name/i), {
      target: { value: "Company handbook note" },
    });
    fireEvent.change(screen.getByLabelText(/Markdown content/i), {
      target: { value: "Applies to the entire team." },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Publish$/i }));

    await waitFor(() =>
      expect(screen.queryByText(/New publication \(Diary \/ Skill \/ Idea\)/i)).not.toBeInTheDocument(),
    );

    expect(harness.mutateCalls).toHaveLength(1);
    const sentBody = harness.mutateCalls[0].mutation.body ?? {};
    expect(sentBody.scope).toBe("company");
    expect("target_id" in sentBody).toBe(false);
    expect(await screen.findByText("Company handbook note")).toBeInTheDocument();
    expect(screen.getByText("Company")).toBeInTheDocument();
    expect(screen.getByText("Applies to the entire team.")).toBeInTheDocument();
  });

  it("surfaces denied publication creation without losing draft text and persists draft across reopen", async () => {
    const harness = createConnectedPublicationHarness({
      denyCreateError: {
        status: 403,
        code: "permission-denied",
        message: "Publishing requires authoritative Manual mode. Switch to Manual mode first.",
      },
    });
    await openNewPublicationModal();

    fireEvent.change(screen.getByLabelText(/^Scope$/i), { target: { value: "project" } });
    const projectSelect = (await screen.findByLabelText(/Target project/i)) as HTMLSelectElement;
    fireEvent.change(projectSelect, {
      target: { value: "project_44444444444444444444444444444444" },
    });
    const titleInput = screen.getByLabelText(/Title \/ Name/i) as HTMLInputElement;
    const bodyTextarea = screen.getByLabelText(/Markdown content/i) as HTMLTextAreaElement;
    fireEvent.change(titleInput, { target: { value: "Draft surviving denial" } });
    fireEvent.change(bodyTextarea, {
      target: { value: "Keep every word of this draft if creation is denied." },
    });

    fireEvent.click(screen.getByRole("button", { name: /^Publish$/i }));

    // Error surfaces visibly inside the modal while modal stays open with draft text intact
    const modal = document.querySelector(".modal-panel") as HTMLElement;
    expect(modal).not.toBeNull();
    expect(
      await within(modal).findByText(
        /Publishing requires authoritative Manual mode\. Switch to Manual mode first\./i,
      ),
    ).toBeInTheDocument();
    expect(screen.getByText(/New publication \(Diary \/ Skill \/ Idea\)/i)).toBeInTheDocument();
    expect(titleInput.value).toBe("Draft surviving denial");
    expect(bodyTextarea.value).toBe("Keep every word of this draft if creation is denied.");
    expect(projectSelect.value).toBe("project_44444444444444444444444444444444");
    expect(harness.publications).toHaveLength(0);

    // Keep draft & close, then reopen and verify draft text and project selection restore
    fireEvent.click(screen.getByRole("button", { name: /Keep draft & close/i }));
    await waitFor(() =>
      expect(screen.queryByText(/New publication \(Diary \/ Skill \/ Idea\)/i)).not.toBeInTheDocument(),
    );

    harness.setDenyCreateError(undefined);
    fireEvent.click(screen.getByRole("button", { name: /New publication/i }));
    await screen.findByText(/Restored unpublished private draft/i);
    expect((screen.getByLabelText(/Title \/ Name/i) as HTMLInputElement).value).toBe(
      "Draft surviving denial",
    );
    expect((screen.getByLabelText(/Markdown content/i) as HTMLTextAreaElement).value).toBe(
      "Keep every word of this draft if creation is denied.",
    );
    expect((screen.getByLabelText(/Target project/i) as HTMLSelectElement).value).toBe(
      "project_44444444444444444444444444444444",
    );
  });

  it("refreshes filtered publication tabs immediately after creation without reload", async () => {
    const harness = createConnectedPublicationHarness();
    render(<App />);
    fireEvent.click(await screen.findByTestId("sidebar-library"));
    fireEvent.click(await screen.findByRole("button", { name: /Publications/i }));

    // Filter to Skill tab before opening New publication
    const skillTab = await screen.findByRole("button", { name: /^Skill$/i });
    fireEvent.click(skillTab);

    const newBtn = await screen.findByRole("button", { name: /New publication/i });
    await waitFor(() => expect(newBtn).not.toBeDisabled());
    fireEvent.click(newBtn);
    await screen.findByText(/New publication \(Diary \/ Skill \/ Idea\)/i);

    fireEvent.change(screen.getByLabelText(/^Kind$/i), { target: { value: "skill" } });
    fireEvent.change(screen.getByLabelText(/^Scope$/i), { target: { value: "project" } });
    fireEvent.change(await screen.findByLabelText(/Target project/i), {
      target: { value: "project_foundation" },
    });
    fireEvent.change(screen.getByLabelText(/Title \/ Name/i), {
      target: { value: "Filtered Skill Readback" },
    });
    fireEvent.change(screen.getByLabelText(/Markdown content/i), {
      target: { value: "Appears on the active Skill tab without reload." },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Publish$/i }));

    await waitFor(() =>
      expect(screen.queryByText(/New publication \(Diary \/ Skill \/ Idea\)/i)).not.toBeInTheDocument(),
    );

    expect(harness.mutateCalls).toHaveLength(1);
    expect(await screen.findByText("Filtered Skill Readback")).toBeInTheDocument();
    expect(screen.getByText("Appears on the active Skill tab without reload.")).toBeInTheDocument();
  });
});
