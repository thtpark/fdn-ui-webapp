import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { PREVIEW_IDS, PreviewCLIEngine } from "../shared/previewData";
import type { ConnectionSnapshot, JSONObject, Mutation, ReadQuery } from "../shared/types";
import { asBool, asNumber, asString } from "../shared/types";
import { base64ToBytes, FILE_CHUNK_SIZE, sha256Hex } from "../shared/fileUpload";

function makeBinaryFixture(size: number, seed: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(size));
  let x = seed >>> 0;
  for (let i = 0; i < size; i++) {
    if (i < 256) {
      out[i] = i;
    } else {
      x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
      out[i] = (x >>> 24) & 0xff;
    }
  }
  return out;
}

function makeSnapshot(): ConnectionSnapshot {
  return {
    connected: true,
    preview: true,
    settings: { executable: "/usr/bin/agent-cli", configuration: "" },
    binding: {
      instance_id: "inst_preview",
      agent_id: PREVIEW_IDS.mira,
      device_id: PREVIEW_IDS.mira,
      generation: 1,
    },
    actor: {
      raw: { id: PREVIEW_IDS.mira, name: "Mira", mode: "manual", revision: 1, founder: true, active: true },
      id: PREVIEW_IDS.mira,
      name: "Mira",
      mode: "manual",
      revision: 1,
      founder: true,
      active: true,
    },
    availableCommands: ["file begin", "file put-chunk", "file finalize", "file publish"],
    unresolvedCount: 0,
  };
}

function installPreviewFetch(
  engine: PreviewCLIEngine,
  hooks?: {
    onMutate?: (mutation: Mutation, operationId: string) => void;
    interceptMutate?: (
      mutation: Mutation,
      operationId: string,
    ) => { status: number; error: { code: string; message: string; retryable: boolean } } | null;
  },
) {
  const snapshot = makeSnapshot();
  vi.stubGlobal(
    "WebSocket",
    class {
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      close() {}
    },
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      const okJson = (payload: unknown, status = 200) => ({
        ok: status >= 200 && status < 300,
        status,
        json: async () => payload,
      });

      if (url.endsWith("/api/connection")) {
        return okJson({ ok: true, snapshot });
      }
      if (url.endsWith("/api/subscriptions")) {
        return okJson({ ok: true });
      }
      if (url.endsWith("/api/proposals")) {
        return okJson({ ok: true, items: [] });
      }
      if (url.endsWith("/api/saved-filters") || url.endsWith("/api/chat/conversations")) {
        return okJson({ ok: true, items: [] });
      }
      if (url.endsWith("/api/chat/providers")) {
        return okJson({ ok: true, providers: [] });
      }
      if (url.endsWith("/api/query")) {
        try {
          const response = engine.query(body as ReadQuery);
          return okJson({ ok: true, response });
        } catch (err) {
          const e = err as { code?: string; message?: string; retryable?: boolean };
          return okJson(
            {
              ok: false,
              error: {
                code: e.code ?? "internal",
                message: e.message ?? String(err),
                retryable: e.retryable ?? false,
              },
            },
            400,
          );
        }
      }
      if (url.endsWith("/api/mutate")) {
        const mutation = body.mutation as Mutation;
        const operationId = (body.operationId as string) || `ui_${Date.now()}`;
        hooks?.onMutate?.(mutation, operationId);
        const intercepted = hooks?.interceptMutate?.(mutation, operationId);
        if (intercepted) {
          return okJson({ ok: false, error: intercepted.error, snapshot }, intercepted.status);
        }
        try {
          const response = engine.mutate(mutation, operationId);
          return okJson({
            ok: true,
            response,
            proposal: {
              id: operationId,
              binding: snapshot.binding,
              settings: snapshot.settings,
              mutation,
              createdAt: 1,
              updatedAt: 1,
              state: "accepted",
              result: response.data,
              warnings: response.warnings,
            },
            snapshot,
          });
        } catch (err) {
          const e = err as { code?: string; message?: string; retryable?: boolean };
          return okJson(
            {
              ok: false,
              error: {
                code: e.code ?? "internal",
                message: e.message ?? String(err),
                retryable: e.retryable ?? false,
              },
              snapshot,
            },
            400,
          );
        }
      }
      return okJson({ ok: false, error: { code: "not-found", message: `Unhandled ${url}` } }, 404);
    }),
  );
}

async function openUploadModal() {
  render(<App />);
  const libraryBtn = await screen.findByTestId("sidebar-library");
  fireEvent.click(libraryBtn);
  const uploadBtn = await screen.findByRole("button", { name: /^Upload$/i });
  fireEvent.click(uploadBtn);
  await screen.findByText(/Upload & Share File/i);
}

describe("Shared Files Upload UI", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uploads a multi-chunk binary fixture through finalization and team publication using supported fields only", async () => {
    const engine = new PreviewCLIEngine();
    const mutations: Array<{ kind: string; operationId: string; body?: JSONObject }> = [];
    installPreviewFetch(engine, {
      onMutate: (m, opId) => {
        mutations.push({ kind: m.kind, operationId: opId, body: m.body });
      },
    });

    await openUploadModal();

    const fixtureBytes = makeBinaryFixture(FILE_CHUNK_SIZE * 2 + 12345, 7);
    const expectedSha = sha256Hex(fixtureBytes);
    const file = new File([fixtureBytes], "multi-chunk-ui.bin", { type: "" });

    const input = screen.getByTestId("file-upload-input") as HTMLInputElement;
    fireEvent.change(input, { target: { files: [file] } });
    await screen.findByText(/multi-chunk-ui\.bin/i);

    fireEvent.click(screen.getByTestId("file-upload-submit"));

    await waitFor(() => {
      expect(screen.queryByText(/Upload & Share File/i)).not.toBeInTheDocument();
    });

    // Verify exact mutation sequence
    expect(mutations.map((m) => m.kind)).toEqual([
      "fileBegin",
      "filePutChunk",
      "filePutChunk",
      "filePutChunk",
      "fileFinalize",
      "filePublish",
    ]);

    // Verify fileBegin sent strictly supported fdn fields
    const beginKeys = Object.keys(mutations[0].body ?? {}).sort();
    expect(beginKeys).toEqual(["delete_after_download", "media_type", "name", "sha256", "size"]);
    expect(mutations[0].body?.media_type).toBe("application/octet-stream");
    expect(mutations[0].body?.sha256).toBe(expectedSha);

    // Verify finalized file in engine matches size, digest, bytes and intended team visibility
    const filesRes = engine.query({ kind: "files" }).data as { items: JSONObject[] };
    const uploaded = filesRes.items.filter((f) => asString(f.name) === "multi-chunk-ui.bin");
    expect(uploaded.length).toBe(1);
    const record = uploaded[0];
    expect(asString(record.state)).toBe("ready");
    expect(asNumber(record.size)).toBe(fixtureBytes.length);
    expect(asString(record.sha256)).toBe(expectedSha);
    expect(asBool(record.team_readable)).toBe(true);

    // Reconstruct raw bytes via fileChunk queries
    const reconstructed = new Uint8Array(fixtureBytes.length);
    for (let off = 0; off < fixtureBytes.length; off += FILE_CHUNK_SIZE) {
      const chunk = engine.query({ kind: "fileChunk", id: asString(record.id), offset: off })
        .data as JSONObject;
      reconstructed.set(base64ToBytes(asString(chunk.data) ?? ""), off);
    }
    expect(sha256Hex(reconstructed)).toBe(expectedSha);

    // UI shows completion notice and displays selected finalized file
    expect(screen.getByText(/finalized and published to team/i)).toBeInTheDocument();
    expect(screen.getByTestId("selected-file-sha256")).toHaveAttribute("title", expectedSha);
  });

  it("shows a visible error and no false success or file when fileBegin is rejected", async () => {
    const engine = new PreviewCLIEngine();
    const initialCount = ((engine.query({ kind: "files" }).data as { items: JSONObject[] }).items)
      .length;
    const calls: string[] = [];

    installPreviewFetch(engine, {
      onMutate: (m) => calls.push(m.kind),
      interceptMutate: (m) => {
        if (m.kind === "fileBegin") {
          return {
            status: 400,
            error: {
              code: "invalid",
              message: "Simulated rejected begin: storage quota exceeded",
              retryable: false,
            },
          };
        }
        return null;
      },
    });

    await openUploadModal();

    const fixtureBytes = makeBinaryFixture(4096, 13);
    const file = new File([fixtureBytes], "rejected-ui.bin", { type: "application/octet-stream" });
    fireEvent.change(screen.getByTestId("file-upload-input"), { target: { files: [file] } });
    fireEvent.click(screen.getByTestId("file-upload-submit"));

    const errBox = await screen.findByTestId("file-upload-error");
    expect(errBox).toHaveTextContent("Simulated rejected begin: storage quota exceeded");
    // Modal remains open; no false success notice; no chunk or finalize calls; zero files added
    expect(screen.getByText(/Upload & Share File/i)).toBeInTheDocument();
    expect(screen.queryByText(/Uploaded rejected-ui\.bin/i)).not.toBeInTheDocument();
    expect(calls).toEqual(["fileBegin"]);
    expect(
      ((engine.query({ kind: "files" }).data as { items: JSONObject[] }).items).length,
    ).toBe(initialCount);
  });

  it("surfaces interrupted chunk transfer error, prevents false success, and resumes without duplicate files", async () => {
    const engine = new PreviewCLIEngine();
    const fixtureBytes = makeBinaryFixture(FILE_CHUNK_SIZE + 8192, 29);
    const expectedSha = sha256Hex(fixtureBytes);
    const beginOps: string[] = [];
    let chunkAttempts = 0;
    let finalizeCalls = 0;

    installPreviewFetch(engine, {
      onMutate: (m, opId) => {
        if (m.kind === "fileBegin") beginOps.push(opId);
        if (m.kind === "fileFinalize") finalizeCalls++;
      },
      interceptMutate: (m) => {
        if (m.kind === "filePutChunk") {
          chunkAttempts++;
          if (chunkAttempts === 2) {
            return {
              status: 400,
              error: {
                code: "unavailable",
                message: "Connection dropped while transferring chunk 2",
                retryable: true,
              },
            };
          }
        }
        return null;
      },
    });

    await openUploadModal();

    const file = new File([fixtureBytes], "resume-ui.bin", { type: "" });
    fireEvent.change(screen.getByTestId("file-upload-input"), { target: { files: [file] } });
    // Choose Keep Private visibility to verify private visibility is also respected
    fireEvent.change(screen.getByLabelText(/Visibility/i), { target: { value: "private" } });
    fireEvent.click(screen.getByTestId("file-upload-submit"));

    const errBox = await screen.findByTestId("file-upload-error");
    expect(errBox).toHaveTextContent("Connection dropped while transferring chunk 2");
    expect(finalizeCalls).toBe(0);
    expect(screen.getByTestId("file-upload-submit")).toHaveTextContent(/Resume upload/i);
    expect(screen.queryByText(/Uploaded resume-ui\.bin/i)).not.toBeInTheDocument();

    // Still uploading, not finalized
    const midMatches = (
      (engine.query({ kind: "files" }).data as { items: JSONObject[] }).items
    ).filter((f) => asString(f.name) === "resume-ui.bin");
    expect(midMatches.length).toBe(1);
    expect(asString(midMatches[0].state)).toBe("uploading");

    // Click Resume upload -> replays exact same fileBegin operationId -> zero duplicate files!
    fireEvent.click(screen.getByTestId("file-upload-submit"));
    await waitFor(() => {
      expect(screen.queryByText(/Upload & Share File/i)).not.toBeInTheDocument();
    });

    expect(beginOps.length).toBe(2);
    expect(beginOps[0]).toBe(beginOps[1]);
    expect(finalizeCalls).toBe(1);

    const finalMatches = (
      (engine.query({ kind: "files" }).data as { items: JSONObject[] }).items
    ).filter((f) => asString(f.name) === "resume-ui.bin");
    expect(finalMatches.length).toBe(1);
    expect(asString(finalMatches[0].state)).toBe("ready");
    expect(asString(finalMatches[0].sha256)).toBe(expectedSha);
    expect(asBool(finalMatches[0].team_readable)).toBe(false);
    expect(screen.getByText(/finalized privately/i)).toBeInTheDocument();
  });

  it("reconciles visibility after a lost publish reply in UI, rejecting false private success and finishing without duplicates", async () => {
    const engine = new PreviewCLIEngine();
    const fixtureBytes = makeBinaryFixture(FILE_CHUNK_SIZE + 4096, 41);
    const expectedSha = sha256Hex(fixtureBytes);
    const beginOps: string[] = [];
    let publishCalls = 0;

    installPreviewFetch(engine, {
      onMutate: (m, opId) => {
        if (m.kind === "fileBegin") beginOps.push(opId);
        if (m.kind === "filePublish") publishCalls++;
      },
      interceptMutate: (m, opId) => {
        if (m.kind === "filePublish" && publishCalls === 1) {
          // Server commits team publication, then the response is lost in transit.
          engine.mutate(m, opId);
          return {
            status: 400,
            error: {
              code: "unavailable",
              message: "Lost publish response after commit",
              retryable: true,
            },
          };
        }
        return null;
      },
    });

    await openUploadModal();

    const file = new File([fixtureBytes], "lost-publish-ui.bin", { type: "" });
    fireEvent.change(screen.getByTestId("file-upload-input"), { target: { files: [file] } });
    // Default visibility is "team" (Publish to Entire Team)
    fireEvent.click(screen.getByTestId("file-upload-submit"));

    const errBox = await screen.findByTestId("file-upload-error");
    expect(errBox).toHaveTextContent("Lost publish response after commit");
    expect(errBox).not.toHaveTextContent(/finalized privately/i);
    expect(screen.getByTestId("file-upload-submit")).toHaveTextContent(/Resume upload/i);
    expect(screen.queryByText(/Uploaded lost-publish-ui\.bin/i)).not.toBeInTheDocument();

    // Server already has the file finalized and team-readable
    const midMatches = (
      (engine.query({ kind: "files" }).data as { items: JSONObject[] }).items
    ).filter((f) => asString(f.name) === "lost-publish-ui.bin");
    expect(midMatches.length).toBe(1);
    expect(asBool(midMatches[0].team_readable)).toBe(true);

    // Switching visibility to Private and resuming must NOT report private success
    fireEvent.change(screen.getByLabelText(/Visibility/i), { target: { value: "private" } });
    fireEvent.click(screen.getByTestId("file-upload-submit"));

    const conflictBox = await screen.findByTestId("file-upload-error");
    expect(conflictBox).toHaveTextContent(/already published to the team/i);
    expect(screen.getByText(/Upload & Share File/i)).toBeInTheDocument();
    expect(screen.queryByText(/Uploaded lost-publish-ui\.bin/i)).not.toBeInTheDocument();
    expect(screen.getByTestId("file-upload-submit")).toHaveTextContent(/Resume upload/i);

    // Switching visibility back to Team and resuming reconciles actual state without duplicate publish/file
    fireEvent.change(screen.getByLabelText(/Visibility/i), { target: { value: "team" } });
    fireEvent.click(screen.getByTestId("file-upload-submit"));

    await waitFor(() => {
      expect(screen.queryByText(/Upload & Share File/i)).not.toBeInTheDocument();
    });

    expect(beginOps.length).toBe(3);
    expect(beginOps[0]).toBe(beginOps[1]);
    expect(beginOps[1]).toBe(beginOps[2]);
    expect(publishCalls).toBe(1);

    const finalMatches = (
      (engine.query({ kind: "files" }).data as { items: JSONObject[] }).items
    ).filter((f) => asString(f.name) === "lost-publish-ui.bin");
    expect(finalMatches.length).toBe(1);
    expect(asString(finalMatches[0].state)).toBe("ready");
    expect(asBool(finalMatches[0].team_readable)).toBe(true);
    expect(asString(finalMatches[0].sha256)).toBe(expectedSha);
    expect(screen.getByText(/finalized and published to team/i)).toBeInTheDocument();
  });

  it("preserves checkpoint when cancelling a resumed upload during hashing in UI and avoids duplicates", async () => {
    const engine = new PreviewCLIEngine();
    const fixtureBytes = makeBinaryFixture(FILE_CHUNK_SIZE * 2 + 4096, 53);
    const expectedSha = sha256Hex(fixtureBytes);
    const beginOps: string[] = [];
    let chunkAttempts = 0;
    let finalizeCalls = 0;

    installPreviewFetch(engine, {
      onMutate: (m, opId) => {
        if (m.kind === "fileBegin") beginOps.push(opId);
        if (m.kind === "fileFinalize") finalizeCalls++;
      },
      interceptMutate: (m) => {
        if (m.kind === "filePutChunk") {
          chunkAttempts++;
          if (chunkAttempts === 2) {
            return {
              status: 400,
              error: {
                code: "unavailable",
                message: "Interrupted on chunk 2 before hash cancel",
                retryable: true,
              },
            };
          }
        }
        return null;
      },
    });

    await openUploadModal();

    const file = new File([fixtureBytes], "cancel-hash-resume-ui.bin", { type: "" });
    const origSlice = file.slice.bind(file);
    let pauseNextHashSlice = false;
    const hashControl: {
      notifyBlocked: (() => void) | null;
      releaseSlice: (() => void) | null;
    } = { notifyBlocked: null, releaseSlice: null };
    const hashBlocked = new Promise<void>((resolve) => {
      hashControl.notifyBlocked = resolve;
    });

    vi.spyOn(file, "slice").mockImplementation((start?: number, end?: number, contentType?: string) => {
      const realBlob = origSlice(start, end, contentType);
      if (pauseNextHashSlice) {
        pauseNextHashSlice = false;
        const gate = new Promise<void>((resolve) => {
          hashControl.releaseSlice = resolve;
        });
        return {
          arrayBuffer: async () => {
            hashControl.notifyBlocked?.();
            await gate;
            const s = start ?? 0;
            const e = end ?? fixtureBytes.length;
            return fixtureBytes.slice(s, e).buffer;
          },
        } as unknown as Blob;
      }
      return realBlob;
    });

    fireEvent.change(screen.getByTestId("file-upload-input"), { target: { files: [file] } });
    fireEvent.change(screen.getByLabelText(/Visibility/i), { target: { value: "private" } });
    fireEvent.click(screen.getByTestId("file-upload-submit"));

    // Pass 1 fails on chunk 2 and surfaces Resume upload
    const errBox = await screen.findByTestId("file-upload-error");
    expect(errBox).toHaveTextContent("Interrupted on chunk 2 before hash cancel");
    expect(screen.getByTestId("file-upload-submit")).toHaveTextContent(/Resume upload/i);
    expect(beginOps.length).toBe(1);

    // Pass 2: start resume, pause during hashing, click Cancel upload
    pauseNextHashSlice = true;
    fireEvent.click(screen.getByTestId("file-upload-submit"));
    await hashBlocked;
    const cancelBtn = await screen.findByTestId("file-upload-cancel");
    fireEvent.click(cancelBtn);
    hashControl.releaseSlice?.();

    const cancelErr = await screen.findByTestId("file-upload-error");
    expect(cancelErr).toHaveTextContent(/Upload cancelled while hashing file/i);
    // Checkpoint must remain intact (button still says Resume upload, no extra fileBegin sent)
    expect(screen.getByTestId("file-upload-submit")).toHaveTextContent(/Resume upload/i);
    expect(beginOps.length).toBe(1);

    // Pass 3: click Resume upload again -> reuses original baseOperationId with zero duplicates
    fireEvent.click(screen.getByTestId("file-upload-submit"));
    await waitFor(() => {
      expect(screen.queryByText(/Upload & Share File/i)).not.toBeInTheDocument();
    });

    expect(beginOps.length).toBe(2);
    expect(beginOps[0]).toBe(beginOps[1]);
    expect(finalizeCalls).toBe(1);

    const finalMatches = (
      (engine.query({ kind: "files" }).data as { items: JSONObject[] }).items
    ).filter((f) => asString(f.name) === "cancel-hash-resume-ui.bin");
    expect(finalMatches.length).toBe(1);
    expect(asString(finalMatches[0].state)).toBe("ready");
    expect(asString(finalMatches[0].sha256)).toBe(expectedSha);
    expect(asBool(finalMatches[0].team_readable)).toBe(false);
    expect(screen.getByText(/finalized privately/i)).toBeInTheDocument();
  });
});
