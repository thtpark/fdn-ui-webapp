import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectionSnapshot, JSONObject, Mutation, ReadQuery } from "../shared/types";
import {
  buildFileDeleteMutation,
  buildFileGrantMutation,
  buildFilePublishMutation,
  fileAccessLabel,
  formatFileOwnerError,
  formatFileOwnerOutcome,
  isFileDeleted,
  isFileSharedWithActor,
  isFileTeamReadable,
  validateFileOwnerReason,
} from "../shared/fileOwnerOps";
import { App } from "../src/App";

const FOUNDER_ID = "agent_11111111111111111111111111111111";
const DELEGATE_ID = "agent_22222222222222222222222222222222";
const WORKER_ID = "agent_33333333333333333333333333333333";

const OWNED_FILE_ID = "file_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const DELEGATE_FILE_ID = "file_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function makeSnapshot(): ConnectionSnapshot {
  return {
    connected: true,
    preview: false,
    settings: { executable: "/usr/bin/agent-cli", configuration: "" },
    availableCommands: ["file"],
    unresolvedCount: 0,
    binding: {
      instance_id: "inst_test",
      agent_id: FOUNDER_ID,
      device_id: FOUNDER_ID,
      generation: 1,
    },
    actor: {
      raw: {
        id: FOUNDER_ID,
        name: "SimFounder",
        mode: "manual",
        revision: 1,
        founder: true,
        active: true,
      },
      id: FOUNDER_ID,
      name: "SimFounder",
      mode: "manual",
      revision: 1,
      founder: true,
      active: true,
    },
  };
}

class MockWebSocket {
  public static instances: MockWebSocket[] = [];
  public onopen: (() => void) | null = null;
  public onmessage: ((ev: { data: string }) => void) | null = null;
  public onclose: (() => void) | null = null;

  constructor() {
    MockWebSocket.instances.push(this);
  }

  public emit(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  public close(): void {}
}

interface MockServerState {
  files: JSONObject[];
  mutateCalls: Array<{ mutation: Mutation; operationId?: string }>;
  mutateHandler: (
    mutation: Mutation,
    state: MockServerState,
  ) => Promise<{ status: number; body: Record<string, unknown> }>;
}

function createMockHarness(
  initialFiles: JSONObject[],
  mutateHandler: MockServerState["mutateHandler"],
) {
  MockWebSocket.instances = [];
  const state: MockServerState = {
    files: initialFiles.map((f) => ({ ...f })),
    mutateCalls: [],
    mutateHandler,
  };
  const snapshot = makeSnapshot();
  const agents: JSONObject[] = [
    { id: FOUNDER_ID, name: "SimFounder", founder: true, active: true, mode: "manual", revision: 1 },
    { id: DELEGATE_ID, name: "SimDelegate", founder: false, active: true, mode: "ai", revision: 1 },
    { id: WORKER_ID, name: "SimWorker", founder: false, active: true, mode: "ai", revision: 1 },
  ];

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const rawBody = typeof init?.body === "string" ? init.body : "";
    const parsed = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

    const jsonResponse = (status: number, body: Record<string, unknown>) => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    });

    if (url.endsWith("/api/connection")) {
      return jsonResponse(200, { ok: true, snapshot });
    }
    if (url.endsWith("/api/subscriptions")) {
      return jsonResponse(200, { ok: true });
    }
    if (url.endsWith("/api/proposals")) {
      return jsonResponse(200, { ok: true, items: [] });
    }
    if (url.endsWith("/api/saved-filters")) {
      return jsonResponse(200, { ok: true, items: [] });
    }
    if (url.endsWith("/api/chat/conversations")) {
      return jsonResponse(200, { ok: true, items: [] });
    }
    if (url.endsWith("/api/chat/providers")) {
      return jsonResponse(200, { ok: true, providers: [] });
    }
    if (url.endsWith("/api/query")) {
      const q = parsed as unknown as ReadQuery;
      if (q.kind === "agents") {
        return jsonResponse(200, { ok: true, response: { data: { items: agents }, warnings: [] } });
      }
      if (q.kind === "files") {
        const items = state.files.filter((f) => (q.archived ? true : !isFileDeleted(f)));
        return jsonResponse(200, { ok: true, response: { data: { items }, warnings: [] } });
      }
      if (q.kind === "file") {
        const found = state.files.find((f) => f.id === q.id);
        if (!found) {
          return jsonResponse(404, {
            ok: false,
            error: { code: "not-found", message: "File not found", retryable: false },
          });
        }
        return jsonResponse(200, { ok: true, response: { data: { ...found }, warnings: [] } });
      }
      return jsonResponse(200, { ok: true, response: { data: { items: [] }, warnings: [] } });
    }
    if (url.endsWith("/api/mutate")) {
      const mutation = parsed.mutation as Mutation;
      const operationId = parsed.operationId as string | undefined;
      state.mutateCalls.push({ mutation, operationId });
      const res = await state.mutateHandler(mutation, state);
      return jsonResponse(res.status, res.body);
    }
    return jsonResponse(404, { ok: false, error: { code: "not-found", message: url } });
  });

  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);

  return { state, snapshot, fetchMock };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("shared/fileOwnerOps helpers", () => {
  it("blocks blank, whitespace, NUL, and overlong reasons before submission", () => {
    expect(validateFileOwnerReason("", "publish").valid).toBe(false);
    expect(validateFileOwnerReason("   \n\t ", "grant").valid).toBe(false);
    expect(validateFileOwnerReason("   ", "revoke").valid).toBe(false);
    expect(validateFileOwnerReason("", "delete").valid).toBe(false);
    expect(validateFileOwnerReason("bad\0reason", "publish").valid).toBe(false);
    expect(validateFileOwnerReason("a".repeat(8193), "delete").valid).toBe(false);

    const ok = validateFileOwnerReason("  Share with verifier  ", "grant");
    expect(ok).toEqual({ valid: true, reason: "Share with verifier" });
  });

  it("builds exact fdn-compatible payloads with expected revision and reason", () => {
    expect(buildFilePublishMutation(OWNED_FILE_ID, "Publish to team", 2)).toEqual({
      kind: "filePublish",
      target: OWNED_FILE_ID,
      revision: 2,
      body: { reason: "Publish to team" },
    });
    expect(buildFileGrantMutation(OWNED_FILE_ID, DELEGATE_ID, false, "Allow review", 2)).toEqual({
      kind: "fileGrant",
      target: OWNED_FILE_ID,
      revision: 2,
      body: { agent_id: DELEGATE_ID, revoke: false, reason: "Allow review" },
    });
    expect(buildFileDeleteMutation(OWNED_FILE_ID, "Cleanup fixture", 4)).toEqual({
      kind: "fileDelete",
      target: OWNED_FILE_ID,
      revision: 4,
      body: { reason: "Cleanup fixture" },
    });
  });

  it("handles canonical fdn file fields and formats actual server outcomes and errors", () => {
    const fdnFile: JSONObject = {
      id: OWNED_FILE_ID,
      name: "report.txt",
      media_type: "text/plain",
      owner_id: DELEGATE_ID,
      state: "ready",
      team_readable: false,
      revision: 2,
    };
    expect(isFileTeamReadable(fdnFile)).toBe(false);
    expect(isFileDeleted(fdnFile)).toBe(false);
    expect(isFileSharedWithActor(fdnFile, FOUNDER_ID)).toBe(true);
    expect(fileAccessLabel(fdnFile)).toBe("Private / Explicit grants");

    const grantNew = formatFileOwnerOutcome({
      action: "grant",
      fileName: "report.txt",
      actorLabel: "SimDelegate",
      agentId: DELEGATE_ID,
      previousRevision: 2,
      result: { ...fdnFile, revision: 3 },
    });
    expect(grantNew.kind).toBe("success");
    expect(grantNew.message).toContain("Granted read access");
    expect(grantNew.message).toContain("rev 2 -> rev 3");

    const grantNoop = formatFileOwnerOutcome({
      action: "grant",
      fileName: "report.txt",
      actorLabel: "SimDelegate",
      agentId: DELEGATE_ID,
      previousRevision: 3,
      result: { ...fdnFile, revision: 3 },
    });
    expect(grantNoop.message).toContain("already had read access");

    const pubUnverified = formatFileOwnerOutcome({
      action: "publish",
      fileName: "report.txt",
      previousRevision: 3,
      result: { ...fdnFile, team_readable: false, revision: 3 },
    });
    expect(pubUnverified.kind).toBe("warning");

    const deleted = formatFileOwnerOutcome({
      action: "delete",
      fileName: "report.txt",
      previousRevision: 4,
      result: { ...fdnFile, state: "deleted", revision: 5, deleted_at: 1797600000 },
    });
    expect(deleted.kind).toBe("success");
    expect(deleted.message).toContain("state: deleted");
    expect(deleted.message).toContain("rev 5");

    expect(
      formatFileOwnerError({
        action: "publish",
        code: "permission-denied",
        message: "only the file's owner may finalize, publish, grant, revoke or delete it",
      }),
    ).toContain("Permission denied:");

    expect(
      formatFileOwnerError({
        action: "delete",
        code: "conflict",
        message: "revision changed; read current state before deciding again",
      }),
    ).toContain("Stale revision:");
  });
});

describe("FilesWorkspace owner operations UI regressions", () => {
  it("blocks blank reasons before submission and shows actual server outcomes for grant, publish, and confirmed delete", async () => {
    const ownedFile: JSONObject = {
      id: OWNED_FILE_ID,
      name: "disposable-owner.txt",
      media_type: "text/plain",
      size: 64,
      owner_id: FOUNDER_ID,
      state: "ready",
      uploaded_bytes: 64,
      team_readable: false,
      delete_after_download: false,
      revision: 2,
      sha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      created_at: 1797600000,
      finalized_at: 1797600001,
    };

    const { state, snapshot } = createMockHarness([ownedFile], async (mutation, s) => {
      const target = s.files.find((f) => f.id === mutation.target);
      if (!target) {
        return {
          status: 400,
          body: { ok: false, error: { code: "not-found", message: "not found", retryable: false } },
        };
      }
      const prevRev = Number(target.revision);
      if (mutation.kind === "fileGrant") {
        target.revision = prevRev + 1;
        return {
          status: 200,
          body: {
            ok: true,
            response: { data: { ...target }, warnings: [] },
            proposal: { id: "ui_grant_1", state: "accepted", result: { ...target } },
            snapshot,
          },
        };
      }
      if (mutation.kind === "filePublish") {
        target.team_readable = true;
        target.published_by = FOUNDER_ID;
        target.published_at = 1797600100;
        target.revision = prevRev + 1;
        return {
          status: 200,
          body: {
            ok: true,
            response: { data: { ...target }, warnings: [] },
            proposal: { id: "ui_pub_1", state: "accepted", result: { ...target } },
            snapshot,
          },
        };
      }
      if (mutation.kind === "fileDelete") {
        target.state = "deleted";
        target.deleted_at = 1797600200;
        target.revision = prevRev + 1;
        return {
          status: 200,
          body: {
            ok: true,
            response: { data: { ...target }, warnings: [] },
            proposal: { id: "ui_del_1", state: "accepted", result: { ...target } },
            snapshot,
          },
        };
      }
      return {
        status: 400,
        body: { ok: false, error: { code: "invalid", message: "unsupported", retryable: false } },
      };
    });

    render(<App />);

    await screen.findByText("SimFounder");
    fireEvent.click(screen.getByTestId("sidebar-library"));

    await screen.findByTestId("file-inspector-owner");
    expect(screen.getAllByText("disposable-owner.txt").length).toBeGreaterThan(0);
    expect(screen.getByTestId("file-inspector-owner")).toHaveTextContent("SimFounder");
    expect(screen.getByTestId("file-inspector-access")).toHaveTextContent("Private / Explicit grants");
    expect(screen.getByTestId("file-inspector-revision")).toHaveTextContent("rev 2");

    // Open Share modal
    fireEvent.click(screen.getByRole("button", { name: /^Share$/i }));
    const shareDialog = await screen.findByRole("dialog", { name: /Share disposable-owner\.txt/i });

    // Blank reason blocks Publish, Grant, and Revoke BEFORE submission (0 calls)
    const reasonInput = within(shareDialog).getByLabelText(/Reason \(required\)/i);
    fireEvent.change(reasonInput, { target: { value: "   " } });
    fireEvent.click(within(shareDialog).getByRole("button", { name: /Publish to entire team/i }));
    expect(within(shareDialog).getByRole("alert")).toHaveTextContent(
      /Enter a reason before publishing/i,
    );
    expect(state.mutateCalls).toHaveLength(0);

    const grantButtons = within(shareDialog).getAllByRole("button", { name: /^Grant access$/i });
    fireEvent.click(grantButtons[0]);
    expect(within(shareDialog).getByRole("alert")).toHaveTextContent(
      /Enter a reason before granting read access/i,
    );
    expect(state.mutateCalls).toHaveLength(0);

    const revokeButtons = within(shareDialog).getAllByRole("button", { name: /^Revoke$/i });
    fireEvent.click(revokeButtons[0]);
    expect(within(shareDialog).getByRole("alert")).toHaveTextContent(
      /Enter a reason before revoking read access/i,
    );
    expect(state.mutateCalls).toHaveLength(0);

    // Grant to SimDelegate with valid reason
    fireEvent.change(reasonInput, { target: { value: "Grant delegate review access" } });
    fireEvent.click(grantButtons[0]);

    await waitFor(() => {
      expect(state.mutateCalls).toHaveLength(1);
    });
    expect(state.mutateCalls[0].mutation).toEqual({
      kind: "fileGrant",
      target: OWNED_FILE_ID,
      revision: 2,
      body: {
        agent_id: DELEGATE_ID,
        revoke: false,
        reason: "Grant delegate review access",
      },
    });
    expect(within(shareDialog).getByRole("status")).toHaveTextContent(
      /Granted read access on disposable-owner\.txt to SimDelegate \(rev 2 -> rev 3\)/i,
    );
    expect(screen.getByTestId("file-inspector-revision")).toHaveTextContent("rev 3");

    // Publish to entire team in same modal (expected revision advanced to 3)
    fireEvent.change(reasonInput, { target: { value: "Publish for team verification" } });
    fireEvent.click(within(shareDialog).getByRole("button", { name: /Publish to entire team/i }));

    await waitFor(() => {
      expect(state.mutateCalls).toHaveLength(2);
    });
    expect(state.mutateCalls[1].mutation).toEqual({
      kind: "filePublish",
      target: OWNED_FILE_ID,
      revision: 3,
      body: { reason: "Publish for team verification" },
    });
    expect(within(shareDialog).getByRole("status")).toHaveTextContent(
      /Published disposable-owner\.txt to the entire team \(rev 3 -> rev 4\)/i,
    );
    expect(
      within(shareDialog).queryByRole("button", { name: /Publish to entire team/i }),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("file-inspector-access")).toHaveTextContent("Team-readable");
    expect(screen.getByTestId("file-inspector-revision")).toHaveTextContent("rev 4");

    // Close Share modal and open Confirmed Deletion modal (0 extra calls on open)
    fireEvent.click(within(shareDialog).getByRole("button", { name: /^Close$/i }));
    fireEvent.click(screen.getByRole("button", { name: /Delete file bytes/i }));
    expect(state.mutateCalls).toHaveLength(2);

    const deleteDialog = await screen.findByRole("dialog", { name: /Delete disposable-owner\.txt/i });
    const deleteReason = within(deleteDialog).getByLabelText(/Deletion reason \(required\)/i);
    const deleteConfirm = within(deleteDialog).getByRole("checkbox");

    // Blank reason blocked before submission
    fireEvent.change(deleteReason, { target: { value: "  " } });
    fireEvent.click(within(deleteDialog).getByRole("button", { name: /Confirm delete/i }));
    expect(within(deleteDialog).getByRole("alert")).toHaveTextContent(
      /Enter a reason before deleting file bytes/i,
    );
    expect(state.mutateCalls).toHaveLength(2);

    // Reason without checkbox confirmation blocked before submission
    fireEvent.change(deleteReason, { target: { value: "Cleanup test artifact" } });
    fireEvent.click(within(deleteDialog).getByRole("button", { name: /Confirm delete/i }));
    expect(within(deleteDialog).getByRole("alert")).toHaveTextContent(
      /Confirm deletion before removing file bytes/i,
    );
    expect(state.mutateCalls).toHaveLength(2);

    // Confirm and delete
    fireEvent.click(deleteConfirm);
    fireEvent.click(within(deleteDialog).getByRole("button", { name: /Confirm delete/i }));

    await waitFor(() => {
      expect(state.mutateCalls).toHaveLength(3);
    });
    expect(state.mutateCalls[2].mutation).toEqual({
      kind: "fileDelete",
      target: OWNED_FILE_ID,
      revision: 4,
      body: { reason: "Cleanup test artifact" },
    });

    const outcomeBanner = await screen.findByTestId("files-outcome-banner");
    expect(outcomeBanner).toHaveTextContent(/Deleted live bytes for disposable-owner\.txt/i);
    expect(outcomeBanner).toHaveTextContent(/state: deleted, rev 5/i);
    expect(screen.getByText(/No files in this location/i)).toBeInTheDocument();

    // Navigate to Recently Deleted and inspect retained tombstone metadata
    fireEvent.click(within(outcomeBanner).getByRole("button", { name: /View in Recently Deleted/i }));
    await waitFor(() => {
      expect(screen.getByTestId("file-inspector-state")).toHaveTextContent("deleted");
    });
    expect(screen.getByTestId("file-inspector-revision")).toHaveTextContent("rev 5");
    expect(screen.queryByRole("button", { name: /Delete file bytes/i })).not.toBeInTheDocument();
  });

  it("shows permission-denied errors without altering displayed ownership or access", async () => {
    const delegateOwnedFile: JSONObject = {
      id: DELEGATE_FILE_ID,
      name: "delegate-private.txt",
      media_type: "text/plain",
      size: 32,
      owner_id: DELEGATE_ID,
      state: "ready",
      uploaded_bytes: 32,
      team_readable: false,
      delete_after_download: false,
      revision: 3,
      sha256: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      created_at: 1797600010,
      finalized_at: 1797600011,
    };

    const { state } = createMockHarness([delegateOwnedFile], async () => ({
      status: 400,
      body: {
        ok: false,
        error: {
          code: "permission-denied",
          message: "only the file's owner may finalize, publish, grant, revoke or delete it",
          retryable: false,
        },
      },
    }));

    render(<App />);
    await screen.findByText("SimFounder");
    fireEvent.click(screen.getByTestId("sidebar-library"));
    await screen.findByTestId("file-inspector-owner");
    expect(screen.getAllByText("delegate-private.txt").length).toBeGreaterThan(0);

    expect(screen.getByTestId("file-inspector-owner")).toHaveTextContent("SimDelegate");
    expect(screen.getByTestId("file-inspector-access")).toHaveTextContent("Private / Explicit grants");
    expect(screen.getByTestId("file-inspector-revision")).toHaveTextContent("rev 3");
    expect(screen.queryByRole("button", { name: /Delete file bytes/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^Share$/i }));
    const shareDialog = await screen.findByRole("dialog", { name: /Share delegate-private\.txt/i });
    const reasonInput = within(shareDialog).getByLabelText(/Reason \(required\)/i);

    fireEvent.change(reasonInput, { target: { value: "Non-owner attempt" } });
    fireEvent.click(within(shareDialog).getByRole("button", { name: /Publish to entire team/i }));

    await waitFor(() => {
      expect(state.mutateCalls).toHaveLength(1);
    });
    expect(within(shareDialog).getByRole("alert")).toHaveTextContent(/Permission denied:/i);
    expect(within(shareDialog).getByRole("alert")).toHaveTextContent(
      /only the file's owner may finalize, publish, grant, revoke or delete it/i,
    );
    // Reason preserved and displayed ownership/access unchanged
    expect((reasonInput as HTMLInputElement).value).toBe("Non-owner attempt");
    expect(screen.getByTestId("file-inspector-owner")).toHaveTextContent("SimDelegate");
    expect(screen.getByTestId("file-inspector-access")).toHaveTextContent("Private / Explicit grants");
    expect(screen.getByTestId("file-inspector-revision")).toHaveTextContent("rev 3");
  });

  it("shows stale revision conflicts without altering displayed ownership or access and avoids false Manual-mode alerts during submit", async () => {
    const ownedFile: JSONObject = {
      id: OWNED_FILE_ID,
      name: "stale-check.txt",
      media_type: "text/plain",
      size: 48,
      owner_id: FOUNDER_ID,
      state: "ready",
      uploaded_bytes: 48,
      team_readable: false,
      delete_after_download: false,
      revision: 2,
      sha256: "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
      created_at: 1797600020,
      finalized_at: 1797600021,
    };

    let releasePending: (() => void) | null = null;
    const { state } = createMockHarness([ownedFile], async () => {
      await new Promise<void>((resolve) => {
        releasePending = resolve;
      });
      return {
        status: 400,
        body: {
          ok: false,
          error: {
            code: "conflict",
            message: "revision changed; read current state before deciding again",
            retryable: false,
          },
        },
      };
    });

    render(<App />);
    await screen.findByText("SimFounder");
    fireEvent.click(screen.getByTestId("sidebar-library"));
    await screen.findByTestId("file-inspector-owner");
    expect(screen.getAllByText("stale-check.txt").length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole("button", { name: /^Share$/i }));
    const shareDialog = await screen.findByRole("dialog", { name: /Share stale-check\.txt/i });

    // Simulate concurrent live refresh updating revision 2 -> 3 while modal stays pinned to rev 2
    act(() => {
      MockWebSocket.instances[0]?.emit({
        type: "observation",
        event: {
          type: "snapshot",
          queryKey: JSON.stringify({ kind: "files" }),
          query: { kind: "files" },
          response: {
            data: { items: [{ ...ownedFile, revision: 3 }] },
            warnings: [],
          },
        },
      });
    });

    expect(within(shareDialog).getByText(/rev 2 -> rev 3/i)).toBeInTheDocument();

    const reasonInput = within(shareDialog).getByLabelText(/Reason \(required\)/i);
    fireEvent.change(reasonInput, { target: { value: "Publish against stale rev" } });
    fireEvent.click(within(shareDialog).getByRole("button", { name: /Publish to entire team/i }));

    await waitFor(() => {
      expect(state.mutateCalls).toHaveLength(1);
    });
    // In-flight submit must NOT flash false "require connected Manual mode" alert or false drift banner
    expect(within(shareDialog).queryByText(/require connected Manual mode/i)).not.toBeInTheDocument();
    expect(within(shareDialog).queryByTestId("share-revision-drift")).not.toBeInTheDocument();
    expect(state.mutateCalls[0].mutation.revision).toBe(2);

    await act(async () => {
      releasePending?.();
    });

    await waitFor(() => {
      expect(within(shareDialog).getByRole("alert")).toHaveTextContent(/Stale revision:/i);
    });
    expect(within(shareDialog).getByRole("button", { name: /Reload latest metadata/i })).toBeInTheDocument();
    expect(screen.getByTestId("file-inspector-owner")).toHaveTextContent("SimFounder");
    expect(screen.getByTestId("file-inspector-access")).toHaveTextContent("Private / Explicit grants");
  });

  it("shows denied and stale errors on confirmed deletion without altering displayed state, ownership, or access", async () => {
    const ownedFile: JSONObject = {
      id: OWNED_FILE_ID,
      name: "protected-file.txt",
      media_type: "text/plain",
      size: 128,
      owner_id: FOUNDER_ID,
      state: "ready",
      uploaded_bytes: 128,
      team_readable: false,
      delete_after_download: false,
      revision: 2,
      sha256: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
      created_at: 1797600030,
      finalized_at: 1797600031,
    };

    let attempt = 0;
    const { state } = createMockHarness([ownedFile], async () => {
      attempt += 1;
      if (attempt === 1) {
        return {
          status: 400,
          body: {
            ok: false,
            error: {
              code: "permission-denied",
              message: "file bytes were explicitly submitted to immutable registry custody; original ownership grants no release deletion or re-sharing",
              retryable: false,
            },
          },
        };
      }
      return {
        status: 400,
        body: {
          ok: false,
          error: {
            code: "conflict",
            message: "revision changed; read current state before deciding again",
            retryable: false,
          },
        },
      };
    });

    render(<App />);
    await screen.findByText("SimFounder");
    fireEvent.click(screen.getByTestId("sidebar-library"));
    await screen.findByTestId("file-inspector-owner");
    expect(screen.getAllByText("protected-file.txt").length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole("button", { name: /Delete file bytes/i }));
    const deleteDialog = await screen.findByRole("dialog", { name: /Delete protected-file\.txt/i });
    const reasonInput = within(deleteDialog).getByLabelText(/Deletion reason \(required\)/i);
    fireEvent.change(reasonInput, { target: { value: "Try deleting custody file" } });
    fireEvent.click(within(deleteDialog).getByRole("checkbox"));
    fireEvent.click(within(deleteDialog).getByRole("button", { name: /Confirm delete/i }));

    await waitFor(() => {
      expect(state.mutateCalls).toHaveLength(1);
    });
    expect(within(deleteDialog).getByRole("alert")).toHaveTextContent(/Permission denied:/i);
    expect((reasonInput as HTMLInputElement).value).toBe("Try deleting custody file");
    expect(screen.getByTestId("file-inspector-owner")).toHaveTextContent("SimFounder");
    expect(screen.getByTestId("file-inspector-access")).toHaveTextContent("Private / Explicit grants");
    expect(screen.getByTestId("file-inspector-state")).toHaveTextContent("ready");
    expect(screen.getByTestId("file-inspector-revision")).toHaveTextContent("rev 2");

    // Second attempt hits stale conflict
    fireEvent.click(within(deleteDialog).getByRole("button", { name: /Confirm delete/i }));
    await waitFor(() => {
      expect(state.mutateCalls).toHaveLength(2);
    });
    expect(within(deleteDialog).getByRole("alert")).toHaveTextContent(/Stale revision:/i);
    expect(within(deleteDialog).getByRole("button", { name: /Reload latest metadata/i })).toBeInTheDocument();
    expect(screen.getByTestId("file-inspector-state")).toHaveTextContent("ready");
    expect(screen.getByTestId("file-inspector-access")).toHaveTextContent("Private / Explicit grants");
  });
});
