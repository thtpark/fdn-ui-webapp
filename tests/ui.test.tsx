import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { PreviewCLIEngine, PREVIEW_IDS } from "../shared/previewData";
import type { CLIFailure, JSONValue, Mutation, ReadQuery } from "../shared/types";

function createMockBackend() {
  const engine = new PreviewCLIEngine();
  const drafts = new Map<string, JSONValue>();
  const mutateCalls: Array<{ mutation: Mutation; operationId?: string; draftKey?: string }> = [];
  const draftPutCalls: Array<{ key: string; value: JSONValue }> = [];
  let failNextMutateWithUncertainAfterApply = false;
  let draftSaveFailure:
    | { status: number; body?: unknown; invalidJson?: boolean }
    | null = null;

  const snapshot = {
    connected: true,
    preview: true,
    settings: { executable: "/usr/local/bin/agent-cli", configuration: "" },
    binding: {
      instance_id: "inst_preview",
      agent_id: PREVIEW_IDS.mira,
      device_id: "dev_preview",
      generation: 1,
    },
    actor: {
      raw: {},
      id: PREVIEW_IDS.mira,
      name: "Mira",
      mode: "manual" as const,
      revision: 2,
      founder: true,
      active: true,
    },
    availableCommands: ["note", "task", "project", "agent"],
    unresolvedCount: 0,
  };

  const jsonResponse = (status: number, body: unknown) => ({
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
      return jsonResponse(200, { ok: true, snapshot });
    }
    if (url.pathname === "/api/subscriptions" && method === "POST") {
      return jsonResponse(200, { ok: true });
    }
    if (url.pathname === "/api/proposals" && method === "GET") {
      return jsonResponse(200, { ok: true, items: [] });
    }
    if (url.pathname === "/api/saved-filters" && method === "GET") {
      return jsonResponse(200, { ok: true, items: [] });
    }
    if (url.pathname === "/api/chat/conversations" && method === "GET") {
      return jsonResponse(200, { ok: true, items: [] });
    }
    if (url.pathname === "/api/chat/providers" && method === "GET") {
      return jsonResponse(200, { ok: true, providers: [] });
    }
    if (url.pathname === "/api/drafts") {
      const key = url.searchParams.get("key") ?? String(parsedBody.key ?? "");
      if (method === "GET") {
        return jsonResponse(200, { ok: true, draft: drafts.get(key) ?? null });
      }
      if (method === "PUT") {
        draftPutCalls.push({ key, value: parsedBody.value });
        if (draftSaveFailure) {
          const failure = draftSaveFailure;
          if (failure.invalidJson) {
            return {
              ok: false,
              status: failure.status,
              json: async () => {
                throw new SyntaxError("Unexpected token S in JSON");
              },
            };
          }
          return jsonResponse(
            failure.status,
            failure.body ?? {
              ok: false,
              error: {
                code: "unavailable",
                message: "Draft storage temporarily unavailable",
                retryable: true,
              },
            },
          );
        }
        drafts.set(key, parsedBody.value);
        return jsonResponse(200, { ok: true });
      }
      if (method === "DELETE") {
        drafts.delete(key);
        return jsonResponse(200, { ok: true });
      }
    }
    if (url.pathname === "/api/query" && method === "POST") {
      try {
        const response = engine.query(parsedBody as ReadQuery);
        return jsonResponse(200, { ok: true, response });
      } catch (err) {
        const f = err as Partial<CLIFailure>;
        return jsonResponse(400, {
          ok: false,
          error: { code: f.code ?? "internal", message: f.message ?? String(err), retryable: f.retryable ?? false },
        });
      }
    }
    if (url.pathname === "/api/mutate" && method === "POST") {
      const req = parsedBody as { mutation: Mutation; operationId?: string; draftKey?: string };
      mutateCalls.push(req);
      const opId = req.operationId || `ui_mock_${mutateCalls.length}`;
      try {
        const response = engine.mutate(req.mutation, opId);
        if (failNextMutateWithUncertainAfterApply) {
          failNextMutateWithUncertainAfterApply = false;
          return jsonResponse(400, {
            ok: false,
            error: {
              code: "unavailable",
              message: "Simulated transport drop after server apply",
              retryable: true,
            },
          });
        }
        if (req.draftKey) drafts.delete(req.draftKey);
        return jsonResponse(200, {
          ok: true,
          response,
          proposal: {
            id: opId,
            state: "accepted",
            result: response.data,
            warnings: response.warnings,
          },
          snapshot,
        });
      } catch (err) {
        const f = err as Partial<CLIFailure>;
        return jsonResponse(400, {
          ok: false,
          error: {
            code: f.code ?? "internal",
            message: f.message ?? String(err),
            retryable: f.retryable ?? false,
          },
        });
      }
    }
    return jsonResponse(404, { ok: false, error: { code: "not-found", message: url.pathname } });
  });

  return {
    engine,
    drafts,
    mutateCalls,
    draftPutCalls,
    fetchMock,
    failNextMutateOnceAfterApply: () => {
      failNextMutateWithUncertainAfterApply = true;
    },
    setDraftSaveFailure: (
      failure: { status: number; body?: unknown; invalidJson?: boolean } | null,
    ) => {
      draftSaveFailure = failure;
    },
  };
}

async function openSharedNotes() {
  render(<App />);
  const libraryBtn = await screen.findByTestId("sidebar-library");
  fireEvent.click(libraryBtn);
  const notesBtn = await screen.findByRole("button", { name: /Shared notes/i });
  fireEvent.click(notesBtn);
  await screen.findByRole("heading", { name: "Shared notes" });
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

  it("blocks blank shared-note reasons before submission and saves exact company, project, and agent notes", async () => {
    const backend = createMockBackend();
    vi.stubGlobal("fetch", backend.fetchMock);
    vi.stubGlobal("WebSocket", class {
      close() {}
    });

    await openSharedNotes();

    const scopeCases: Array<{
      tab: "Company" | "Project" | "Agent";
      scope: "company" | "project" | "agent";
      targetId?: string;
      expectedRev: number;
      markdown: string;
      reason: string;
    }> = [
      {
        tab: "Company",
        scope: "company",
        expectedRev: 3,
        markdown: "## Company Update\n\n- Keep reasons explicit.\n",
        reason: "Document company note reason rule",
      },
      {
        tab: "Project",
        scope: "project",
        targetId: PREVIEW_IDS.project,
        expectedRev: 2,
        markdown: "## Project Update\n\nVerify `note set` history.\n",
        reason: "Update project checklist",
      },
      {
        tab: "Agent",
        scope: "agent",
        targetId: PREVIEW_IDS.mira,
        expectedRev: 1,
        markdown: "## Mira Note\n\nManual verification active.\n",
        reason: "Record agent operating note",
      },
    ];

    for (const sc of scopeCases) {
      fireEvent.click(screen.getByRole("button", { name: sc.tab }));
      const editBtn = await screen.findByRole("button", { name: "Edit notes" });
      await waitFor(() => expect(editBtn).not.toBeDisabled());
      fireEvent.click(editBtn);

      const modal = await screen.findByText(/Edit shared notes/i);
      const panel = modal.closest(".modal-panel") as HTMLElement;
      expect(within(panel).getByText(`Expected revision: ${sc.expectedRev}`)).toBeInTheDocument();

      const contentBox = within(panel).getByLabelText("Markdown content") as HTMLTextAreaElement;
      const reasonInput = within(panel).getByLabelText(/Non-secret reason/i) as HTMLInputElement;
      const publishBtn = within(panel).getByRole("button", { name: "Publish" });

      fireEvent.change(contentBox, { target: { value: sc.markdown } });

      // Empty reason blocked before submission
      const callsBeforeBlank = backend.mutateCalls.length;
      fireEvent.click(publishBtn);
      expect(await within(panel).findByRole("alert")).toHaveTextContent(
        "A clear non-secret reason is required.",
      );
      expect(backend.mutateCalls.length).toBe(callsBeforeBlank);

      // Whitespace-only reason blocked before submission
      fireEvent.change(reasonInput, { target: { value: "   \t  " } });
      fireEvent.click(publishBtn);
      expect(await within(panel).findByRole("alert")).toHaveTextContent(
        "A clear non-secret reason is required.",
      );
      expect(backend.mutateCalls.length).toBe(callsBeforeBlank);

      // Empty body + blank reason also blocked before clear confirmation
      fireEvent.change(contentBox, { target: { value: "" } });
      fireEvent.click(publishBtn);
      expect(within(panel).queryByText("Clear shared note content?")).not.toBeInTheDocument();
      expect(backend.mutateCalls.length).toBe(callsBeforeBlank);

      // Valid Markdown and non-secret reason submits once and updates note + history
      fireEvent.change(contentBox, { target: { value: sc.markdown } });
      fireEvent.change(reasonInput, { target: { value: `  ${sc.reason}  ` } });
      fireEvent.click(publishBtn);

      await waitFor(() => expect(screen.queryByText(/Edit shared notes/i)).not.toBeInTheDocument());
      expect(backend.mutateCalls.length).toBe(callsBeforeBlank + 1);
      const sent = backend.mutateCalls[backend.mutateCalls.length - 1];
      expect(sent.operationId).toMatch(/^ui_/);
      expect(sent.mutation).toEqual({
        kind: "noteSet",
        revision: sc.expectedRev,
        body: {
          scope: sc.scope,
          ...(sc.targetId ? { target_id: sc.targetId } : {}),
          content: sc.markdown,
          reason: sc.reason,
        },
      });

      await waitFor(() =>
        expect(screen.getByText(`Rev ${sc.expectedRev + 1}`)).toBeInTheDocument(),
      );
      const histRes = backend.engine.query({
        kind: "noteHistory",
        scope: sc.scope,
        id: sc.targetId,
      });
      const items = (histRes.data as { items: Array<Record<string, unknown>> }).items;
      expect(items[0].reason).toBe(sc.reason);
      expect((items[0].snapshot as Record<string, unknown>).content).toBe(sc.markdown);
      expect((items[0].snapshot as Record<string, unknown>).revision).toBe(sc.expectedRev + 1);
    }
  });

  it("replays the exact same operation ID after an uncertain outcome without duplicating saves or history", async () => {
    const backend = createMockBackend();
    vi.stubGlobal("fetch", backend.fetchMock);
    vi.stubGlobal("WebSocket", class {
      close() {}
    });

    await openSharedNotes();
    fireEvent.click(screen.getByRole("button", { name: "Project" }));
    const editBtn = await screen.findByRole("button", { name: "Edit notes" });
    await waitFor(() => expect(editBtn).not.toBeDisabled());
    fireEvent.click(editBtn);

    const panel = (await screen.findByText(/Edit shared notes/i)).closest(".modal-panel") as HTMLElement;
    fireEvent.change(within(panel).getByLabelText("Markdown content"), {
      target: { value: "## Idempotent Retry\n\nSingle history entry.\n" },
    });
    fireEvent.change(within(panel).getByLabelText(/Non-secret reason/i), {
      target: { value: "Verify replay deduplication" },
    });

    backend.failNextMutateOnceAfterApply();
    fireEvent.click(within(panel).getByRole("button", { name: "Publish" }));
    expect(await within(panel).findByRole("alert")).toHaveTextContent(
      "Simulated transport drop after server apply",
    );

    // Retry unchanged form -> reuses identical operationId and does not duplicate
    fireEvent.click(within(panel).getByRole("button", { name: "Publish" }));
    await waitFor(() => expect(screen.queryByText(/Edit shared notes/i)).not.toBeInTheDocument());

    expect(backend.mutateCalls).toHaveLength(2);
    expect(backend.mutateCalls[0].operationId).toBe(backend.mutateCalls[1].operationId);

    const noteData = backend.engine.query({
      kind: "note",
      scope: "project",
      id: PREVIEW_IDS.project,
    }).data as { revision: number; content: string };
    expect(noteData.revision).toBe(3);
    expect(noteData.content).toBe("## Idempotent Retry\n\nSingle history entry.\n");

    const histItems = (
      backend.engine.query({ kind: "noteHistory", scope: "project", id: PREVIEW_IDS.project })
        .data as { items: Array<Record<string, unknown>> }
    ).items;
    expect(histItems).toHaveLength(1);
    expect(histItems[0].reason).toBe("Verify replay deduplication");
  });

  it("surfaces stale-revision conflict, preserves newer server content, and retains draft through close and reopen", async () => {
    const backend = createMockBackend();
    vi.stubGlobal("fetch", backend.fetchMock);
    vi.stubGlobal("WebSocket", class {
      close() {}
    });

    await openSharedNotes();
    fireEvent.click(screen.getByRole("button", { name: "Project" }));
    const editBtn = await screen.findByRole("button", { name: "Edit notes" });
    await waitFor(() => expect(editBtn).not.toBeDisabled());
    fireEvent.click(editBtn);

    const panel = (await screen.findByText(/Edit shared notes/i)).closest(".modal-panel") as HTMLElement;
    expect(within(panel).getByText("Expected revision: 2")).toBeInTheDocument();

    // Advance the server note concurrently while the modal is open
    const newerServerContent = "## Newer Server Revision 3\n\nMust stay intact on conflict.";
    backend.engine.mutate(
      {
        kind: "noteSet",
        revision: 2,
        body: {
          scope: "project",
          target_id: PREVIEW_IDS.project,
          content: newerServerContent,
          reason: "External delegate saved revision 3",
        },
      },
      "op_external_rev3",
    );

    const draftMarkdown = "## Local Draft\n\nUnpublished edit with stale base.";
    const draftReason = "Publish local draft against rev 2";
    fireEvent.change(within(panel).getByLabelText("Markdown content"), {
      target: { value: draftMarkdown },
    });
    fireEvent.change(within(panel).getByLabelText(/Non-secret reason/i), {
      target: { value: draftReason },
    });

    fireEvent.click(within(panel).getByRole("button", { name: "Publish" }));

    // Conflict surfaces clearly and keeps modal + draft intact
    const alert = await within(panel).findByRole("alert");
    expect(alert).toHaveTextContent("notes revision changed");
    expect((within(panel).getByLabelText("Markdown content") as HTMLTextAreaElement).value).toBe(
      draftMarkdown,
    );
    expect((within(panel).getByLabelText(/Non-secret reason/i) as HTMLInputElement).value).toBe(
      draftReason,
    );

    // Server note still holds the newer content at rev 3
    const serverNote = backend.engine.query({
      kind: "note",
      scope: "project",
      id: PREVIEW_IDS.project,
    }).data as { revision: number; content: string };
    expect(serverNote.revision).toBe(3);
    expect(serverNote.content).toBe(newerServerContent);

    // Close via Keep draft & close -> underlying page shows preserved newer server content at Rev 3
    fireEvent.click(within(panel).getByRole("button", { name: /Keep draft & close/i }));
    await waitFor(() => expect(screen.queryByText(/Edit shared notes/i)).not.toBeInTheDocument());
    expect(await screen.findByText("Rev 3")).toBeInTheDocument();
    expect(screen.getByText(/Must stay intact on conflict\./)).toBeInTheDocument();

    // Reopen -> draft content and reason are restored and expected revision is updated to 3
    fireEvent.click(screen.getByRole("button", { name: "Edit notes" }));
    const reopenedPanel = (await screen.findByText(/Edit shared notes/i)).closest(
      ".modal-panel",
    ) as HTMLElement;
    expect(within(reopenedPanel).getByText("Expected revision: 3")).toBeInTheDocument();
    await waitFor(() =>
      expect(
        within(reopenedPanel).getByText("Restored unpublished private draft for this identity."),
      ).toBeInTheDocument(),
    );
    expect(
      (within(reopenedPanel).getByLabelText("Markdown content") as HTMLTextAreaElement).value,
    ).toBe(draftMarkdown);
    expect(
      (within(reopenedPanel).getByLabelText(/Non-secret reason/i) as HTMLInputElement).value,
    ).toBe(draftReason);
    expect(within(reopenedPanel).getByText("Current server note (Rev 3)")).toBeInTheDocument();
  });

  it("keeps the note editor open on failed draft storage after a revision conflict and restores edits after retry and reopen", async () => {
    const backend = createMockBackend();
    vi.stubGlobal("fetch", backend.fetchMock);
    vi.stubGlobal("WebSocket", class {
      close() {}
    });

    await openSharedNotes();
    fireEvent.click(screen.getByRole("button", { name: "Project" }));
    const editBtn = await screen.findByRole("button", { name: "Edit notes" });
    await waitFor(() => expect(editBtn).not.toBeDisabled());
    fireEvent.click(editBtn);

    const panel = (await screen.findByText(/Edit shared notes/i)).closest(".modal-panel") as HTMLElement;
    expect(within(panel).getByText("Expected revision: 2")).toBeInTheDocument();

    const newerServerContent = "## Newer Server Revision 3\n\nPreserved despite 503 draft failure.";
    backend.engine.mutate(
      {
        kind: "noteSet",
        revision: 2,
        body: {
          scope: "project",
          target_id: PREVIEW_IDS.project,
          content: newerServerContent,
          reason: "External delegate saved revision 3",
        },
      },
      "op_external_rev3_draft_fail",
    );

    const draftMarkdown = "## Unpublished Local Edits\n\nMust survive 503 draft write failures.";
    const draftReason = "Save edits after conflict draft retry";
    fireEvent.change(within(panel).getByLabelText("Markdown content"), {
      target: { value: draftMarkdown },
    });
    fireEvent.change(within(panel).getByLabelText(/Non-secret reason/i), {
      target: { value: draftReason },
    });

    // Fail draft writes with 503 during conflict handling
    backend.setDraftSaveFailure({ status: 503 });
    fireEvent.click(within(panel).getByRole("button", { name: "Publish" }));

    const alertAfterConflict = await within(panel).findByRole("alert");
    expect(alertAfterConflict).toHaveTextContent("notes revision changed");
    expect(alertAfterConflict).toHaveTextContent("Draft storage temporarily unavailable");
    expect(alertAfterConflict).toHaveTextContent(/saving your local draft failed/i);
    expect(alertAfterConflict).not.toHaveTextContent(/draft is saved/i);
    expect(within(panel).getByRole("button", { name: "Retry saving draft" })).toBeInTheDocument();
    expect((within(panel).getByLabelText("Markdown content") as HTMLTextAreaElement).value).toBe(
      draftMarkdown,
    );
    expect((within(panel).getByLabelText(/Non-secret reason/i) as HTMLInputElement).value).toBe(
      draftReason,
    );
    expect(backend.drafts.size).toBe(0);

    // Server note must stay intact at Rev 3
    const serverNote = backend.engine.query({
      kind: "note",
      scope: "project",
      id: PREVIEW_IDS.project,
    }).data as { revision: number; content: string };
    expect(serverNote.revision).toBe(3);
    expect(serverNote.content).toBe(newerServerContent);

    // Clicking "Keep draft & close" while draft storage still fails keeps editor open with edits intact
    fireEvent.click(within(panel).getByRole("button", { name: /Keep draft & close/i }));
    await waitFor(() => expect(backend.draftPutCalls.length).toBe(2));
    expect(screen.getByText(/Edit shared notes/i)).toBeInTheDocument();
    const alertAfterCloseAttempt = within(panel).getByRole("alert");
    expect(alertAfterCloseAttempt).toHaveTextContent("Draft storage temporarily unavailable");
    expect(alertAfterCloseAttempt).not.toHaveTextContent(/draft is saved/i);
    expect((within(panel).getByLabelText("Markdown content") as HTMLTextAreaElement).value).toBe(
      draftMarkdown,
    );
    expect((within(panel).getByLabelText(/Non-secret reason/i) as HTMLInputElement).value).toBe(
      draftReason,
    );
    expect(backend.drafts.size).toBe(0);

    // Clicking Cancel -> "Keep draft & close" inside the discard prompt also stays open on 503
    fireEvent.click(within(panel).getByRole("button", { name: "Cancel" }));
    const discardCard = (await within(panel).findByText("Discard unpublished changes?")).closest(
      ".card",
    ) as HTMLElement;
    backend.setDraftSaveFailure({ status: 503, invalidJson: true });
    fireEvent.click(within(discardCard).getByRole("button", { name: /Keep draft & close/i }));
    await waitFor(() => expect(backend.draftPutCalls.length).toBe(3));
    expect(screen.getByText(/Edit shared notes/i)).toBeInTheDocument();
    expect(within(panel).getByRole("alert")).toHaveTextContent("HTTP 503");
    expect((within(panel).getByLabelText("Markdown content") as HTMLTextAreaElement).value).toBe(
      draftMarkdown,
    );
    expect((within(panel).getByLabelText(/Non-secret reason/i) as HTMLInputElement).value).toBe(
      draftReason,
    );
    expect(backend.drafts.size).toBe(0);

    // Draft storage recovers -> retrying via "Keep draft & close" saves and closes cleanly
    backend.setDraftSaveFailure(null);
    fireEvent.click(within(panel).getByRole("button", { name: /Keep draft & close/i }));
    await waitFor(() => expect(screen.queryByText(/Edit shared notes/i)).not.toBeInTheDocument());
    expect(backend.drafts.size).toBe(1);
    expect(await screen.findByText("Rev 3")).toBeInTheDocument();
    expect(screen.getByText(/Preserved despite 503 draft failure\./)).toBeInTheDocument();

    // Reopen -> exact Markdown and reason are restored on Expected revision 3
    fireEvent.click(screen.getByRole("button", { name: "Edit notes" }));
    const reopenedPanel = (await screen.findByText(/Edit shared notes/i)).closest(
      ".modal-panel",
    ) as HTMLElement;
    expect(within(reopenedPanel).getByText("Expected revision: 3")).toBeInTheDocument();
    await waitFor(() =>
      expect(
        within(reopenedPanel).getByText("Restored unpublished private draft for this identity."),
      ).toBeInTheDocument(),
    );
    expect(
      (within(reopenedPanel).getByLabelText("Markdown content") as HTMLTextAreaElement).value,
    ).toBe(draftMarkdown);
    expect(
      (within(reopenedPanel).getByLabelText(/Non-secret reason/i) as HTMLInputElement).value,
    ).toBe(draftReason);
    expect(within(reopenedPanel).getByText("Current server note (Rev 3)")).toBeInTheDocument();

    // Publishing the restored draft succeeds against Rev 3 and advances to Rev 4
    fireEvent.click(within(reopenedPanel).getByRole("button", { name: "Publish" }));
    await waitFor(() => expect(screen.queryByText(/Edit shared notes/i)).not.toBeInTheDocument());
    const finalNote = backend.engine.query({
      kind: "note",
      scope: "project",
      id: PREVIEW_IDS.project,
    }).data as { revision: number; content: string };
    expect(finalNote.revision).toBe(4);
    expect(finalNote.content).toBe(draftMarkdown);
    expect(backend.drafts.size).toBe(0);
  });

  it("allows in-place retry via Retry saving draft after conflict storage failure", async () => {
    const backend = createMockBackend();
    vi.stubGlobal("fetch", backend.fetchMock);
    vi.stubGlobal("WebSocket", class {
      close() {}
    });

    await openSharedNotes();
    fireEvent.click(screen.getByRole("button", { name: "Project" }));
    const editBtn = await screen.findByRole("button", { name: "Edit notes" });
    await waitFor(() => expect(editBtn).not.toBeDisabled());
    fireEvent.click(editBtn);

    const panel = (await screen.findByText(/Edit shared notes/i)).closest(".modal-panel") as HTMLElement;

    backend.engine.mutate(
      {
        kind: "noteSet",
        revision: 2,
        body: {
          scope: "project",
          target_id: PREVIEW_IDS.project,
          content: "## Server Rev 3",
          reason: "External update",
        },
      },
      "op_external_rev3_inline_retry",
    );

    const draftMarkdown = "## Inline Retry Draft";
    const draftReason = "Retry draft save in place";
    fireEvent.change(within(panel).getByLabelText("Markdown content"), {
      target: { value: draftMarkdown },
    });
    fireEvent.change(within(panel).getByLabelText(/Non-secret reason/i), {
      target: { value: draftReason },
    });

    backend.setDraftSaveFailure({ status: 503 });
    fireEvent.click(within(panel).getByRole("button", { name: "Publish" }));

    const retryBtn = await within(panel).findByRole("button", { name: "Retry saving draft" });
    expect(within(panel).getByRole("alert")).not.toHaveTextContent(/draft is saved/i);

    // Recover draft storage and retry in place
    backend.setDraftSaveFailure(null);
    fireEvent.click(retryBtn);

    await waitFor(() =>
      expect(within(panel).getByText("Private draft saved locally.")).toBeInTheDocument(),
    );
    expect(within(panel).queryByRole("button", { name: "Retry saving draft" })).not.toBeInTheDocument();
    expect(within(panel).getByRole("alert")).toHaveTextContent(/your draft is saved/i);
    expect(backend.drafts.size).toBe(1);

    // Close and reopen to confirm persisted draft
    fireEvent.click(within(panel).getByRole("button", { name: /Keep draft & close/i }));
    await waitFor(() => expect(screen.queryByText(/Edit shared notes/i)).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "Edit notes" }));
    const reopenedPanel = (await screen.findByText(/Edit shared notes/i)).closest(
      ".modal-panel",
    ) as HTMLElement;
    await waitFor(() =>
      expect(
        within(reopenedPanel).getByText("Restored unpublished private draft for this identity."),
      ).toBeInTheDocument(),
    );
    expect(
      (within(reopenedPanel).getByLabelText("Markdown content") as HTMLTextAreaElement).value,
    ).toBe(draftMarkdown);
    expect(
      (within(reopenedPanel).getByLabelText(/Non-secret reason/i) as HTMLInputElement).value,
    ).toBe(draftReason);
  });
});
