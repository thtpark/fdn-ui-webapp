import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { validateKnowledgeChangeInput } from "../shared/knowledge";
import type { JSONObject, Mutation, ReadQuery } from "../shared/types";
import { App } from "../src/App";

interface MockKnowledgeRecord extends JSONObject {
  id: string;
  kind: "memory" | "skill" | "knowledge";
  name: string;
  content: string;
  revision: number;
  archived: boolean;
  selected: boolean;
  updated_at: number;
}

function createConnectedKnowledgeBackend(initialItems: MockKnowledgeRecord[] = []) {
  const knowledge = new Map<string, MockKnowledgeRecord>(
    initialItems.map((item) => [item.id, { ...item }]),
  );
  const drafts = new Map<string, unknown>();
  const mutateCalls: Array<{ mutation: Mutation; draftKey?: string }> = [];

  const snapshot = {
    connected: true,
    preview: false,
    settings: { executable: "/usr/bin/agent-cli", configuration: "" },
    binding: {
      instance_id: "inst_synth_01",
      agent_id: "agent_11111111111111111111111111111111",
      device_id: "dev_synth_01",
      generation: 1,
    },
    actor: {
      raw: {},
      id: "agent_11111111111111111111111111111111",
      name: "SynthFounder",
      mode: "manual",
      revision: 1,
      founder: true,
      active: true,
    },
    availableCommands: ["knowledge put", "knowledge list", "knowledge show"],
    unresolvedCount: 0,
  };

  const jsonResp = (status: number, body: unknown) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl = typeof input === "string" ? input : input.toString();
    const url = new URL(rawUrl, "http://127.0.0.1:4177");
    const method = (init?.method ?? "GET").toUpperCase();
    const parsedBody = init?.body ? JSON.parse(String(init.body)) : {};

    if (url.pathname === "/api/connection" && method === "GET") {
      return jsonResp(200, { ok: true, snapshot });
    }
    if (url.pathname === "/api/proposals" && method === "GET") {
      return jsonResp(200, { ok: true, items: [] });
    }
    if (url.pathname === "/api/saved-filters" && method === "GET") {
      return jsonResp(200, { ok: true, items: [] });
    }
    if (url.pathname === "/api/chat/conversations" && method === "GET") {
      return jsonResp(200, { ok: true, items: [] });
    }
    if (url.pathname === "/api/chat/providers" && method === "GET") {
      return jsonResp(200, { ok: true, providers: [] });
    }
    if (url.pathname === "/api/subscriptions" && method === "POST") {
      return jsonResp(200, { ok: true });
    }
    if (url.pathname === "/api/drafts") {
      if (method === "GET") {
        const key = url.searchParams.get("key") ?? "";
        return jsonResp(200, { ok: true, draft: drafts.get(key) ?? null });
      }
      if (method === "PUT") {
        drafts.set(parsedBody.key, parsedBody.value);
        return jsonResp(200, { ok: true });
      }
      if (method === "DELETE") {
        const key = url.searchParams.get("key") ?? "";
        drafts.delete(key);
        return jsonResp(200, { ok: true });
      }
    }
    if (url.pathname === "/api/query" && method === "POST") {
      const q = parsedBody as ReadQuery;
      if (q.kind === "knowledge") {
        const items = Array.from(knowledge.values())
          .filter((item) => (q.archived ? true : !item.archived))
          .sort((a, b) => a.id.localeCompare(b.id));
        return jsonResp(200, { ok: true, response: { data: items, warnings: [] } });
      }
      if (q.kind === "knowledgeItem") {
        const found = q.id ? knowledge.get(q.id) : undefined;
        if (!found) {
          return jsonResp(404, {
            ok: false,
            error: { code: "not-found", message: "private knowledge not found", retryable: false },
          });
        }
        return jsonResp(200, { ok: true, response: { data: found, warnings: [] } });
      }
      if (q.kind === "taskSummary") {
        return jsonResp(200, { ok: true, response: { data: {}, warnings: [] } });
      }
      return jsonResp(200, { ok: true, response: { data: { items: [] }, warnings: [] } });
    }
    if (url.pathname === "/api/mutate" && method === "POST") {
      const mutation = parsedBody.mutation as Mutation;
      const draftKey = parsedBody.draftKey as string | undefined;
      mutateCalls.push({ mutation, draftKey });

      if (mutation.kind === "knowledgePut") {
        try {
          const validated = validateKnowledgeChangeInput(
            (mutation.body ?? {}) as Record<string, unknown>,
          );
          const id = `${validated.kind}:${validated.name}`;
          const existing = knowledge.get(id);
          const curRev = existing?.revision ?? 0;
          if (curRev !== validated.expected_revision) {
            return jsonResp(400, {
              ok: false,
              error: {
                code: "conflict",
                message: "private knowledge revision changed",
                retryable: false,
              },
              proposal: { id: "ui_conflict", state: "rejected" },
              snapshot,
            });
          }
          const saved: MockKnowledgeRecord = {
            id,
            kind: validated.kind,
            name: validated.name,
            content: validated.content,
            revision: curRev + 1,
            archived: validated.archived,
            selected: validated.selected,
            updated_at: 1797634000,
          };
          knowledge.set(id, saved);
          if (draftKey) drafts.delete(draftKey);
          return jsonResp(200, {
            ok: true,
            response: { data: saved, operation_id: "ui_ok", warnings: [] },
            proposal: { id: "ui_ok", state: "accepted", result: saved },
            snapshot,
          });
        } catch (err) {
          const failure = err as Error & { code?: string };
          return jsonResp(400, {
            ok: false,
            error: {
              code: failure.code ?? "invalid",
              message: failure.message,
              retryable: false,
            },
            proposal: { id: "ui_invalid", state: "rejected" },
            snapshot,
          });
        }
      }
      return jsonResp(200, {
        ok: true,
        response: { data: {}, operation_id: "ui_other", warnings: [] },
        proposal: { id: "ui_other", state: "accepted", result: {} },
        snapshot,
      });
    }

    return jsonResp(200, { ok: true });
  });

  return { fetchMock, knowledge, drafts, mutateCalls };
}

async function openPrivateKnowledgeView() {
  await waitFor(() => expect(screen.getByTestId("sidebar-library")).toBeInTheDocument());
  fireEvent.click(screen.getByTestId("sidebar-library"));
  const navBtn = await screen.findByRole("button", { name: /Private knowledge/i });
  fireEvent.click(navBtn);
  await screen.findByRole("button", { name: /\bNew\b/i });
}

afterEach(() => {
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

  it("creates private knowledge at revision 0, edits at returned revision, preserves flags, and reopens accurately", async () => {
    const backend = createConnectedKnowledgeBackend();
    vi.stubGlobal("fetch", backend.fetchMock);
    vi.stubGlobal("WebSocket", class {
      close() {}
    });

    render(<App />);
    await openPrivateKnowledgeView();

    // 1. Create at revision 0
    fireEvent.click(screen.getByRole("button", { name: /\bNew\b/i }));
    const modal = await screen.findByText("New private knowledge");
    const panel = modal.closest(".modal-panel") as HTMLElement;
    expect(within(panel).getByText("Expected revision: 0")).toBeInTheDocument();

    fireEvent.change(within(panel).getByLabelText("Kind"), { target: { value: "skill" } });
    fireEvent.change(within(panel).getByLabelText("Name"), { target: { value: "synth-notes" } });
    fireEvent.change(within(panel).getByPlaceholderText("Write Markdown content..."), {
      target: { value: "First synthetic content" },
    });
    const selectedCheckbox = within(panel).getByLabelText(/Include in selected prompt context/i);
    fireEvent.click(selectedCheckbox);
    expect(selectedCheckbox).toBeChecked();

    fireEvent.click(within(panel).getByRole("button", { name: /^Publish$/ }));
    await waitFor(() => expect(screen.queryByText("New private knowledge")).not.toBeInTheDocument());

    expect(backend.mutateCalls).toHaveLength(1);
    const createBody = backend.mutateCalls[0].mutation.body as Record<string, unknown>;
    expect(Object.keys(createBody).sort()).toEqual([
      "archived",
      "content",
      "expected_revision",
      "kind",
      "name",
      "selected",
    ]);
    expect("id" in createBody).toBe(false);
    expect(createBody).toEqual({
      kind: "skill",
      name: "synth-notes",
      content: "First synthetic content",
      expected_revision: 0,
      archived: false,
      selected: true,
    });

    // Verify rendered detail view
    await screen.findByRole("heading", { name: "synth-notes" });
    expect(screen.getByText(/Rev 1/)).toBeInTheDocument();
    expect(screen.getByText("First synthetic content")).toBeInTheDocument();

    // 2. Reopen Edit and edit ONLY content -> must preserve selected=true, archived=false and send expected_revision=1
    fireEvent.click(screen.getByRole("button", { name: /^Edit$/ }));
    const editTitle = await screen.findByText("Edit private knowledge");
    const editPanel = editTitle.closest(".modal-panel") as HTMLElement;
    expect(within(editPanel).getByText("Expected revision: 1")).toBeInTheDocument();
    expect(within(editPanel).getByLabelText("Kind")).toHaveValue("skill");
    expect(within(editPanel).getByLabelText("Kind")).toBeDisabled();
    expect(within(editPanel).getByLabelText("Name")).toHaveValue("synth-notes");
    expect(within(editPanel).getByLabelText("Name")).toBeDisabled();
    expect(within(editPanel).getByPlaceholderText("Write Markdown content...")).toHaveValue(
      "First synthetic content",
    );
    expect(within(editPanel).getByLabelText(/Include in selected prompt context/i)).toBeChecked();
    expect(within(editPanel).getByLabelText(/Archive this record/i)).not.toBeChecked();

    fireEvent.change(within(editPanel).getByPlaceholderText("Write Markdown content..."), {
      target: { value: "Second synthetic revision" },
    });
    fireEvent.click(within(editPanel).getByRole("button", { name: /^Publish$/ }));
    await waitFor(() => expect(screen.queryByText("Edit private knowledge")).not.toBeInTheDocument());

    expect(backend.mutateCalls).toHaveLength(2);
    expect(backend.mutateCalls[1].mutation.body).toEqual({
      kind: "skill",
      name: "synth-notes",
      content: "Second synthetic revision",
      expected_revision: 1,
      archived: false,
      selected: true,
    });

    // 3. Reopen Edit to verify rev 2, content, and flags; then archive (must clear & disable selected)
    await screen.findByText(/Rev 2/);
    fireEvent.click(screen.getByRole("button", { name: /^Edit$/ }));
    const reopenTitle = await screen.findByText("Edit private knowledge");
    const reopenPanel = reopenTitle.closest(".modal-panel") as HTMLElement;
    expect(within(reopenPanel).getByText("Expected revision: 2")).toBeInTheDocument();
    expect(within(reopenPanel).getByPlaceholderText("Write Markdown content...")).toHaveValue(
      "Second synthetic revision",
    );
    expect(within(reopenPanel).getByLabelText(/Include in selected prompt context/i)).toBeChecked();

    fireEvent.click(within(reopenPanel).getByLabelText(/Archive this record/i));
    expect(within(reopenPanel).getByLabelText(/Archive this record/i)).toBeChecked();
    expect(within(reopenPanel).getByLabelText(/Include in selected prompt context/i)).not.toBeChecked();
    expect(within(reopenPanel).getByLabelText(/Include in selected prompt context/i)).toBeDisabled();

    fireEvent.click(within(reopenPanel).getByRole("button", { name: /^Publish$/ }));
    await waitFor(() => expect(screen.queryByText("Edit private knowledge")).not.toBeInTheDocument());

    expect(backend.mutateCalls[2].mutation.body).toEqual({
      kind: "skill",
      name: "synth-notes",
      content: "Second synthetic revision",
      expected_revision: 2,
      archived: true,
      selected: false,
    });

    // Entry disappears until Include archived is checked, then reopens with archived=true preserved
    await screen.findByText("No private knowledge entries yet.");
    fireEvent.click(screen.getByLabelText(/Include archived/i));
    await screen.findByText(/Rev 3/);
    fireEvent.click(screen.getByRole("button", { name: /^Edit$/ }));
    const archEditPanel = (await screen.findByText("Edit private knowledge")).closest(
      ".modal-panel",
    ) as HTMLElement;
    expect(within(archEditPanel).getByText("Expected revision: 3")).toBeInTheDocument();
    expect(within(archEditPanel).getByLabelText(/Archive this record/i)).toBeChecked();
    expect(within(archEditPanel).getByLabelText(/Include in selected prompt context/i)).not.toBeChecked();
    expect(within(archEditPanel).getByLabelText(/Include in selected prompt context/i)).toBeDisabled();
  });

  it("preserves stale draft base revision across repeated close/reopen cycles until explicitly accepted or discarded", async () => {
    const backend = createConnectedKnowledgeBackend([
      {
        id: "memory:stale-entry",
        kind: "memory",
        name: "stale-entry",
        content: "Original rev 1",
        revision: 1,
        archived: false,
        selected: false,
        updated_at: 1797634000,
      },
    ]);
    vi.stubGlobal("fetch", backend.fetchMock);
    vi.stubGlobal("WebSocket", class {
      close() {}
    });

    render(<App />);
    await openPrivateKnowledgeView();
    await screen.findByRole("heading", { name: "stale-entry" });

    // Open Edit at rev 1, edit content and toggle selected=true
    fireEvent.click(screen.getByRole("button", { name: /^Edit$/ }));
    const panel = (await screen.findByText("Edit private knowledge")).closest(
      ".modal-panel",
    ) as HTMLElement;
    expect(within(panel).getByText("Expected revision: 1")).toBeInTheDocument();

    fireEvent.change(within(panel).getByPlaceholderText("Write Markdown content..."), {
      target: { value: "My unsaved draft edit" },
    });
    fireEvent.click(within(panel).getByLabelText(/Include in selected prompt context/i));

    // Simulate concurrent external update advancing the item to rev 2
    backend.knowledge.set("memory:stale-entry", {
      id: "memory:stale-entry",
      kind: "memory",
      name: "stale-entry",
      content: "External rev 2",
      revision: 2,
      archived: false,
      selected: false,
      updated_at: 1797634100,
    });

    // Submit stale rev 1 -> must fail with conflict, keep modal open, preserve inputs & persist rev 1 draft
    fireEvent.click(within(panel).getByRole("button", { name: /^Publish$/ }));
    await within(panel).findByTestId("knowledge-conflict-banner");
    expect(within(panel).getByText(/private knowledge revision changed/i)).toBeInTheDocument();
    expect(within(panel).getByPlaceholderText("Write Markdown content...")).toHaveValue(
      "My unsaved draft edit",
    );
    expect(within(panel).getByLabelText(/Include in selected prompt context/i)).toBeChecked();
    expect(backend.drafts.get("knowledgeEdit:memory:stale-entry")).toMatchObject({
      body: "My unsaved draft edit",
      archived: false,
      selected: true,
      expected_revision: 1,
    });

    // Cycle 1: Keep draft & close -> reopen Edit at refreshed rev 2 -> base revision must remain 1 with mismatch warning
    fireEvent.click(within(panel).getByRole("button", { name: /Keep draft & close/i }));
    await waitFor(() => expect(screen.queryByText("Edit private knowledge")).not.toBeInTheDocument());
    await screen.findByText(/Rev 2/);
    expect(backend.drafts.get("knowledgeEdit:memory:stale-entry")).toMatchObject({
      body: "My unsaved draft edit",
      selected: true,
      expected_revision: 1,
    });

    fireEvent.click(screen.getByRole("button", { name: /^Edit$/ }));
    const reopened1 = (await screen.findByText("Edit private knowledge")).closest(
      ".modal-panel",
    ) as HTMLElement;
    await within(reopened1).findByTestId("knowledge-draft-revision-warning");
    expect(within(reopened1).getByText("Expected revision: 1")).toBeInTheDocument();
    expect(
      within(reopened1).getByText(/saved from revision 1; current entry is revision 2/i),
    ).toBeInTheDocument();
    expect(within(reopened1).getByPlaceholderText("Write Markdown content...")).toHaveValue(
      "My unsaved draft edit",
    );
    expect(within(reopened1).getByLabelText(/Include in selected prompt context/i)).toBeChecked();

    // Edit draft further without accepting rev 2, then Cycle 2: Keep draft & close again -> base revision must STILL be 1
    fireEvent.change(within(reopened1).getByPlaceholderText("Write Markdown content..."), {
      target: { value: "My unsaved draft edit (cycle 2)" },
    });
    fireEvent.click(within(reopened1).getByRole("button", { name: /Keep draft & close/i }));
    await waitFor(() => expect(screen.queryByText("Edit private knowledge")).not.toBeInTheDocument());
    expect(backend.drafts.get("knowledgeEdit:memory:stale-entry")).toMatchObject({
      body: "My unsaved draft edit (cycle 2)",
      archived: false,
      selected: true,
      expected_revision: 1,
    });

    // Cycle 2 reopen: warning and rev 1 base must STILL be intact
    fireEvent.click(screen.getByRole("button", { name: /^Edit$/ }));
    const reopened2 = (await screen.findByText("Edit private knowledge")).closest(
      ".modal-panel",
    ) as HTMLElement;
    await within(reopened2).findByTestId("knowledge-draft-revision-warning");
    expect(within(reopened2).getByText("Expected revision: 1")).toBeInTheDocument();
    expect(
      within(reopened2).getByText(/saved from revision 1; current entry is revision 2/i),
    ).toBeInTheDocument();
    expect(within(reopened2).getByPlaceholderText("Write Markdown content...")).toHaveValue(
      "My unsaved draft edit (cycle 2)",
    );
    expect(within(reopened2).getByLabelText(/Include in selected prompt context/i)).toBeChecked();

    // Publishing without explicitly accepting rev 2 must STILL fail with conflict (cannot overwrite concurrent edit)
    fireEvent.click(within(reopened2).getByRole("button", { name: /^Publish$/ }));
    await within(reopened2).findByTestId("knowledge-conflict-banner");
    expect(backend.mutateCalls[backend.mutateCalls.length - 1].mutation.body).toMatchObject({
      expected_revision: 1,
    });
    expect(backend.knowledge.get("memory:stale-entry")).toMatchObject({
      revision: 2,
      content: "External rev 2",
      selected: false,
      archived: false,
    });
    expect(backend.drafts.get("knowledgeEdit:memory:stale-entry")).toMatchObject({
      body: "My unsaved draft edit (cycle 2)",
      expected_revision: 1,
    });

    // Explicitly accept revision 2 -> header and stored draft advance to 2, warning clears, then publish succeeds
    fireEvent.click(
      within(reopened2).getByRole("button", { name: /Use revision 2 & keep draft/i }),
    );
    expect(within(reopened2).getByText("Expected revision: 2")).toBeInTheDocument();
    expect(within(reopened2).queryByTestId("knowledge-draft-revision-warning")).not.toBeInTheDocument();
    expect(within(reopened2).queryByTestId("knowledge-conflict-banner")).not.toBeInTheDocument();
    await waitFor(() =>
      expect(backend.drafts.get("knowledgeEdit:memory:stale-entry")).toMatchObject({
        body: "My unsaved draft edit (cycle 2)",
        expected_revision: 2,
      }),
    );

    fireEvent.click(within(reopened2).getByRole("button", { name: /^Publish$/ }));
    await waitFor(() => expect(screen.queryByText("Edit private knowledge")).not.toBeInTheDocument());
    expect(backend.knowledge.get("memory:stale-entry")).toMatchObject({
      revision: 3,
      content: "My unsaved draft edit (cycle 2)",
      selected: true,
      archived: false,
    });
    expect(backend.drafts.has("knowledgeEdit:memory:stale-entry")).toBe(false);

    // Path B: Inline conflict resolution ("Use revision 4 & keep draft")
    await screen.findByText(/Rev 3/);
    fireEvent.click(screen.getByRole("button", { name: /^Edit$/ }));
    const panel2 = (await screen.findByText("Edit private knowledge")).closest(
      ".modal-panel",
    ) as HTMLElement;
    fireEvent.change(within(panel2).getByPlaceholderText("Write Markdown content..."), {
      target: { value: "Inline conflict draft" },
    });
    backend.knowledge.set("memory:stale-entry", {
      id: "memory:stale-entry",
      kind: "memory",
      name: "stale-entry",
      content: "External rev 4",
      revision: 4,
      archived: false,
      selected: true,
      updated_at: 1797634200,
    });
    fireEvent.click(within(panel2).getByRole("button", { name: /^Publish$/ }));
    await within(panel2).findByTestId("knowledge-conflict-banner");
    fireEvent.click(within(panel2).getByRole("button", { name: /Use revision 4 & keep draft/i }));
    expect(within(panel2).getByText("Expected revision: 4")).toBeInTheDocument();
    expect(within(panel2).getByPlaceholderText("Write Markdown content...")).toHaveValue(
      "Inline conflict draft",
    );

    fireEvent.click(within(panel2).getByRole("button", { name: /^Publish$/ }));
    await waitFor(() => expect(screen.queryByText("Edit private knowledge")).not.toBeInTheDocument());
    expect(backend.knowledge.get("memory:stale-entry")).toMatchObject({
      revision: 5,
      content: "Inline conflict draft",
      selected: true,
      archived: false,
    });
    expect(backend.drafts.has("knowledgeEdit:memory:stale-entry")).toBe(false);
  });

  it("allows accepting newer revision directly from mismatch banner or discarding stale draft", async () => {
    const backend = createConnectedKnowledgeBackend([
      {
        id: "memory:stale-actions",
        kind: "memory",
        name: "stale-actions",
        content: "Server rev 2 content",
        revision: 2,
        archived: false,
        selected: false,
        updated_at: 1797634300,
      },
    ]);
    // Pre-seed a stale draft saved from revision 1
    backend.drafts.set("knowledgeEdit:memory:stale-actions", {
      title: "stale-actions",
      body: "Stale rev 1 draft",
      criteria: "",
      reason: "",
      kind: "memory",
      archived: false,
      selected: true,
      expected_revision: 1,
    });
    vi.stubGlobal("fetch", backend.fetchMock);
    vi.stubGlobal("WebSocket", class {
      close() {}
    });

    render(<App />);
    await openPrivateKnowledgeView();
    await screen.findByRole("heading", { name: "stale-actions" });

    // Reopen -> accept rev 2 directly from mismatch banner -> Keep draft & close -> reopen has no mismatch
    fireEvent.click(screen.getByRole("button", { name: /^Edit$/ }));
    const panel = (await screen.findByText("Edit private knowledge")).closest(
      ".modal-panel",
    ) as HTMLElement;
    await within(panel).findByTestId("knowledge-draft-revision-warning");
    expect(within(panel).getByText("Expected revision: 1")).toBeInTheDocument();

    fireEvent.click(within(panel).getByRole("button", { name: /Use revision 2 & keep draft/i }));
    expect(within(panel).getByText("Expected revision: 2")).toBeInTheDocument();
    expect(within(panel).queryByTestId("knowledge-draft-revision-warning")).not.toBeInTheDocument();

    fireEvent.click(within(panel).getByRole("button", { name: /Keep draft & close/i }));
    await waitFor(() => expect(screen.queryByText("Edit private knowledge")).not.toBeInTheDocument());
    expect(backend.drafts.get("knowledgeEdit:memory:stale-actions")).toMatchObject({
      body: "Stale rev 1 draft",
      selected: true,
      expected_revision: 2,
    });

    // Advance entry to rev 3 externally -> draft at rev 2 is now stale -> Discard draft & load rev 3
    backend.knowledge.set("memory:stale-actions", {
      id: "memory:stale-actions",
      kind: "memory",
      name: "stale-actions",
      content: "Server rev 3 content",
      revision: 3,
      archived: false,
      selected: false,
      updated_at: 1797634400,
    });
    fireEvent.click(screen.getByRole("button", { name: /Refresh private knowledge/i }));
    await screen.findByText(/Rev 3/);

    fireEvent.click(screen.getByRole("button", { name: /^Edit$/ }));
    const panel2 = (await screen.findByText("Edit private knowledge")).closest(
      ".modal-panel",
    ) as HTMLElement;
    await within(panel2).findByTestId("knowledge-draft-revision-warning");
    expect(within(panel2).getByText("Expected revision: 2")).toBeInTheDocument();
    expect(
      within(panel2).getByText(/saved from revision 2; current entry is revision 3/i),
    ).toBeInTheDocument();

    fireEvent.click(within(panel2).getByRole("button", { name: /Discard draft & load rev 3/i }));
    expect(within(panel2).getByText("Expected revision: 3")).toBeInTheDocument();
    expect(within(panel2).getByPlaceholderText("Write Markdown content...")).toHaveValue(
      "Server rev 3 content",
    );
    expect(within(panel2).getByLabelText(/Include in selected prompt context/i)).not.toBeChecked();
    expect(within(panel2).queryByTestId("knowledge-draft-revision-warning")).not.toBeInTheDocument();
    await waitFor(() => expect(backend.drafts.has("knowledgeEdit:memory:stale-actions")).toBe(false));
  });

  it("preserves kind, name, content, and flags for new private knowledge drafts", async () => {
    const backend = createConnectedKnowledgeBackend();
    vi.stubGlobal("fetch", backend.fetchMock);
    vi.stubGlobal("WebSocket", class {
      close() {}
    });

    render(<App />);
    await openPrivateKnowledgeView();

    fireEvent.click(screen.getByRole("button", { name: /\bNew\b/i }));
    const panel = (await screen.findByText("New private knowledge")).closest(
      ".modal-panel",
    ) as HTMLElement;

    fireEvent.change(within(panel).getByLabelText("Kind"), { target: { value: "knowledge" } });
    fireEvent.change(within(panel).getByLabelText("Name"), { target: { value: "draft-note" } });
    fireEvent.change(within(panel).getByPlaceholderText("Write Markdown content..."), {
      target: { value: "Saved draft body" },
    });
    fireEvent.click(within(panel).getByLabelText(/Include in selected prompt context/i));

    fireEvent.click(within(panel).getByRole("button", { name: /Keep draft & close/i }));
    await waitFor(() => expect(screen.queryByText("New private knowledge")).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: /\bNew\b/i }));
    const reopened = (await screen.findByText("New private knowledge")).closest(
      ".modal-panel",
    ) as HTMLElement;
    await within(reopened).findByText(/Restored unpublished private draft/i);
    expect(within(reopened).getByLabelText("Kind")).toHaveValue("knowledge");
    expect(within(reopened).getByLabelText("Name")).toHaveValue("draft-note");
    expect(within(reopened).getByPlaceholderText("Write Markdown content...")).toHaveValue(
      "Saved draft body",
    );
    expect(within(reopened).getByLabelText(/Include in selected prompt context/i)).toBeChecked();
  });
});
