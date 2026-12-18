import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FILE_CHUNK_SIZE, sha256HexSync } from "../shared/fileIntegrity";
import {
  exportFileCopy,
  type SaveFilePickerFn,
  type SaveFilePickerHandle,
} from "../src/utils/fileExport";
import { App } from "../src/App";

function makeFixture(size: number): Uint8Array {
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    out[i] = (i * 73 + (i >> 8) * 29 + 7) & 0xff;
  }
  return out;
}

function jsonResp(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ "Content-Type": "application/json" }),
    json: async () => body,
    arrayBuffer: async () => new TextEncoder().encode(JSON.stringify(body)).buffer,
  } as unknown as Response;
}

function bytesResp(bytes: Uint8Array, headers: Record<string, string> = {}): Response {
  const copy = bytes.slice();
  return {
    ok: true,
    status: 200,
    headers: new Headers(headers),
    arrayBuffer: async () => copy.buffer,
    json: async () => ({}),
  } as unknown as Response;
}

function makeMockPicker(opts?: {
  abort?: boolean;
  corruptReadback?: boolean;
  deny?: boolean;
}) {
  let written: Uint8Array | null = null;
  let closed = false;
  let aborted = false;
  let removed = false;

  const picker: SaveFilePickerFn = vi.fn(async () => {
    if (opts?.abort) {
      throw new DOMException("The user aborted a request.", "AbortError");
    }
    if (opts?.deny) {
      throw new DOMException("Permission denied.", "NotAllowedError");
    }
    const handle: SaveFilePickerHandle = {
      name: "fixture.bin",
      createWritable: async () => ({
        write: async (data) => {
          if (data instanceof Uint8Array) written = data.slice();
          else if (data instanceof ArrayBuffer) written = new Uint8Array(data).slice();
          else written = new Uint8Array(await data.arrayBuffer());
        },
        close: async () => {
          closed = true;
        },
        abort: async () => {
          aborted = true;
          written = null;
        },
      }),
      getFile: async () => {
        const stored = written ?? new Uint8Array(0);
        const returned = opts?.corruptReadback
          ? (() => {
              const bad = stored.slice();
              if (bad.length > 0) bad[0] ^= 0xff;
              return bad;
            })()
          : stored;
        return {
          size: returned.byteLength,
          arrayBuffer: async () => returned.slice().buffer,
        };
      },
      remove: async () => {
        removed = true;
        written = null;
      },
    };
    return handle;
  });

  return {
    picker,
    state: () => ({ written, closed, aborted, removed }),
  };
}

describe("Web file export client & FilesWorkspace UI", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete (window as unknown as { foundationDesktop?: unknown }).foundationDesktop;
    delete (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker;
  });

  it("verifies multi-chunk bytes, saves via showSaveFilePicker, verifies readback, and only then commits receipt", async () => {
    const fileId = "file_11111111111111111111111111111111";
    const payload = makeFixture(FILE_CHUNK_SIZE * 2 + 4321);
    const sha256 = sha256HexSync(payload);
    const calls: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        calls.push(url);
        if (url === `/api/files/${fileId}/export/prepare`) {
          return jsonResp(200, {
            ok: true,
            export_id: "exp_123",
            file_id: fileId,
            name: "multi-chunk.bin",
            media_type: "application/octet-stream",
            size: payload.byteLength,
            sha256,
            chunks: 3,
          });
        }
        if (url === "/api/files/export/exp_123/bytes") {
          return bytesResp(payload, {
            "x-foundation-file-size": String(payload.byteLength),
            "x-foundation-file-sha256": sha256,
          });
        }
        if (url === "/api/files/export/exp_123/commit") {
          return jsonResp(200, {
            ok: true,
            file_id: fileId,
            name: "multi-chunk.bin",
            media_type: "application/octet-stream",
            size: payload.byteLength,
            sha256,
            chunks: 3,
            verified: true,
            receipt: { file_id: fileId, size: payload.byteLength, sha256, content_deleted: false },
          });
        }
        return jsonResp(404, { ok: false, error: { code: "not-found", message: "Unexpected URL" } });
      }),
    );

    const mockPicker = makeMockPicker();
    const outcome = await exportFileCopy({
      file: { id: fileId, name: "multi-chunk.bin", size: payload.byteLength, sha256 },
      saveFilePicker: mockPicker.picker,
    });

    expect(outcome.status).toBe("exported");
    if (outcome.status === "exported") {
      expect(outcome.size).toBe(payload.byteLength);
      expect(outcome.sha256).toBe(sha256);
      expect(outcome.chunks).toBe(3);
    }
    expect(mockPicker.state().closed).toBe(true);
    expect(mockPicker.state().written?.byteLength).toBe(payload.byteLength);
    expect(sha256HexSync(mockPicker.state().written!)).toBe(sha256);
    expect(calls).toEqual([
      `/api/files/${fileId}/export/prepare`,
      "/api/files/export/exp_123/bytes",
      "/api/files/export/exp_123/commit",
    ]);
  });

  it("cancels cleanly on save-picker AbortError without committing receipt or leaving saved bytes", async () => {
    const fileId = "file_22222222222222222222222222222222";
    const payload = makeFixture(4096);
    const sha256 = sha256HexSync(payload);
    const calls: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        calls.push(url);
        if (url === `/api/files/${fileId}/export/prepare`) {
          return jsonResp(200, {
            ok: true,
            export_id: "exp_abort",
            file_id: fileId,
            name: "cancel-me.bin",
            media_type: "application/octet-stream",
            size: payload.byteLength,
            sha256,
            chunks: 1,
          });
        }
        if (url === "/api/files/export/exp_abort/bytes") {
          return bytesResp(payload, {
            "x-foundation-file-size": String(payload.byteLength),
            "x-foundation-file-sha256": sha256,
          });
        }
        if (url === "/api/files/export/exp_abort/cancel") {
          return jsonResp(200, { ok: true, cancelled: true });
        }
        return jsonResp(500, { ok: false, error: { code: "internal", message: "Unexpected commit" } });
      }),
    );

    const mockPicker = makeMockPicker({ abort: true });
    const outcome = await exportFileCopy({
      file: { id: fileId, name: "cancel-me.bin", size: payload.byteLength, sha256 },
      saveFilePicker: mockPicker.picker,
    });

    expect(outcome.status).toBe("cancelled");
    expect(mockPicker.state().written).toBeNull();
    expect(calls).toContain("/api/files/export/exp_abort/cancel");
    expect(calls).not.toContain("/api/files/export/exp_abort/commit");
  });

  it("rejects client-side truncated stream, SHA-256 mismatch, and post-save corruption without committing", async () => {
    const fileId = "file_33333333333333333333333333333333";
    const payload = makeFixture(2048);
    const sha256 = sha256HexSync(payload);

    // 1. Truncated /bytes stream
    const truncCalls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        truncCalls.push(url);
        if (url.endsWith("/prepare")) {
          return jsonResp(200, {
            ok: true,
            export_id: "exp_trunc",
            file_id: fileId,
            name: "trunc.bin",
            media_type: "application/octet-stream",
            size: payload.byteLength,
            sha256,
            chunks: 1,
          });
        }
        if (url.endsWith("/bytes")) {
          return bytesResp(payload.subarray(0, 1024)); // Truncated half!
        }
        if (url.endsWith("/cancel")) return jsonResp(200, { ok: true, cancelled: true });
        return jsonResp(500, { ok: false });
      }),
    );
    const picker1 = makeMockPicker();
    const truncOutcome = await exportFileCopy({
      file: { id: fileId, name: "trunc.bin", size: payload.byteLength, sha256 },
      saveFilePicker: picker1.picker,
    });
    expect(truncOutcome.status).toBe("failed");
    if (truncOutcome.status === "failed") {
      expect(truncOutcome.message.toLowerCase()).toContain("truncated");
    }
    expect(picker1.picker).not.toHaveBeenCalled();
    expect(truncCalls).toContain("/api/files/export/exp_trunc/cancel");
    expect(truncCalls).not.toContain("/api/files/export/exp_trunc/commit");

    // 2. Hash mismatch on /bytes stream
    const badBytes = payload.slice();
    badBytes[10] ^= 0xff;
    const hashCalls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        hashCalls.push(url);
        if (url.endsWith("/prepare")) {
          return jsonResp(200, {
            ok: true,
            export_id: "exp_hash",
            file_id: fileId,
            name: "bad.bin",
            media_type: "application/octet-stream",
            size: payload.byteLength,
            sha256,
            chunks: 1,
          });
        }
        if (url.endsWith("/bytes")) {
          return bytesResp(badBytes);
        }
        if (url.endsWith("/cancel")) return jsonResp(200, { ok: true, cancelled: true });
        return jsonResp(500, { ok: false });
      }),
    );
    const picker2 = makeMockPicker();
    const hashOutcome = await exportFileCopy({
      file: { id: fileId, name: "bad.bin", size: payload.byteLength, sha256 },
      saveFilePicker: picker2.picker,
    });
    expect(hashOutcome.status).toBe("failed");
    if (hashOutcome.status === "failed") {
      expect(hashOutcome.message.toLowerCase()).toContain("sha-256");
    }
    expect(picker2.picker).not.toHaveBeenCalled();
    expect(hashCalls).toContain("/api/files/export/exp_hash/cancel");
    expect(hashCalls).not.toContain("/api/files/export/exp_hash/commit");

    // 3. Post-save readback corruption removes corrupt file and never commits
    const readbackCalls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        readbackCalls.push(url);
        if (url.endsWith("/prepare")) {
          return jsonResp(200, {
            ok: true,
            export_id: "exp_rb",
            file_id: fileId,
            name: "corrupt-disk.bin",
            media_type: "application/octet-stream",
            size: payload.byteLength,
            sha256,
            chunks: 1,
          });
        }
        if (url.endsWith("/bytes")) return bytesResp(payload);
        if (url.endsWith("/cancel")) return jsonResp(200, { ok: true, cancelled: true });
        return jsonResp(500, { ok: false });
      }),
    );
    const picker3 = makeMockPicker({ corruptReadback: true });
    const rbOutcome = await exportFileCopy({
      file: { id: fileId, name: "corrupt-disk.bin", size: payload.byteLength, sha256 },
      saveFilePicker: picker3.picker,
    });
    expect(rbOutcome.status).toBe("failed");
    expect(picker3.state().removed).toBe(true);
    expect(readbackCalls).toContain("/api/files/export/exp_rb/cancel");
    expect(readbackCalls).not.toContain("/api/files/export/exp_rb/commit");
  });

  it("uses Electron save dialog path + direct verified server export and handles dialog cancellation", async () => {
    const fileId = "file_44444444444444444444444444444444";
    const payload = makeFixture(1024);
    const sha256 = sha256HexSync(payload);
    const saveFileMock = vi.fn();
    (window as unknown as { foundationDesktop: unknown }).foundationDesktop = {
      isElectron: true,
      platform: "linux",
      pickFile: vi.fn(),
      saveFile: saveFileMock,
      onMenuAction: () => () => {},
    };

    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        calls.push(url);
        if (url === "/api/query") {
          return jsonResp(200, {
            ok: true,
            response: {
              data: {
                id: fileId,
                name: "desktop.bin",
                media_type: "application/octet-stream",
                size: payload.byteLength,
                sha256,
                state: "ready",
              },
              warnings: [],
            },
          });
        }
        if (url === `/api/files/${fileId}/export`) {
          return jsonResp(200, {
            ok: true,
            file_id: fileId,
            name: "desktop.bin",
            media_type: "application/octet-stream",
            size: payload.byteLength,
            sha256,
            chunks: 1,
            verified: true,
            saved_path: "/home/user/desktop.bin",
            receipt: { file_id: fileId, size: payload.byteLength, sha256, content_deleted: false },
          });
        }
        return jsonResp(404, { ok: false });
      }),
    );

    // 1. User cancels Electron Save dialog
    saveFileMock.mockResolvedValueOnce(null);
    const cancelRes = await exportFileCopy({
      file: { id: fileId, name: "desktop.bin", size: payload.byteLength, sha256 },
    });
    expect(cancelRes.status).toBe("cancelled");
    expect(calls).not.toContain(`/api/files/${fileId}/export`);

    // 2. User selects destination path
    saveFileMock.mockResolvedValueOnce("/home/user/desktop.bin");
    const okRes = await exportFileCopy({
      file: { id: fileId, name: "desktop.bin", size: payload.byteLength, sha256 },
    });
    expect(okRes.status).toBe("exported");
    if (okRes.status === "exported") {
      expect(okRes.savedPath).toBe("/home/user/desktop.bin");
    }
    expect(calls).toContain(`/api/files/${fileId}/export`);
  });

  it("renders denial error and supports mid-download Cancel export button in FilesWorkspace without reporting success", async () => {
    const fileId = "file_55555555555555555555555555555555";
    const sha256 = sha256HexSync(makeFixture(512));
    let mode: "deny" | "hang" = "deny";

    const connectedSnapshot = {
      connected: true,
      preview: false,
      settings: { executable: "/usr/bin/agent-cli", configuration: "" },
      actor: {
        raw: {},
        id: "agent_11111111111111111111111111111111",
        name: "SimDelegate",
        mode: "manual",
        revision: 1,
        founder: false,
        active: true,
      },
      availableCommands: [],
      unresolvedCount: 0,
    };

    vi.stubGlobal("WebSocket", class {
      close() {}
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/api/connection") {
          return jsonResp(200, { ok: true, snapshot: connectedSnapshot });
        }
        if (url === "/api/query") {
          const q = JSON.parse(String(init?.body ?? "{}")) as { kind: string };
          if (q.kind === "files") {
            return jsonResp(200, {
              ok: true,
              response: {
                data: {
                  items: [
                    {
                      id: fileId,
                      name: "secret.bin",
                      media_type: "application/octet-stream",
                      size: 512,
                      sha256,
                      owner_id: "agent_22222222222222222222222222222222",
                      state: "ready",
                      team_readable: false,
                    },
                  ],
                },
                warnings: [],
              },
            });
          }
          return jsonResp(200, { ok: true, response: { data: { items: [] }, warnings: [] } });
        }
        if (url === `/api/files/${fileId}/export/prepare`) {
          if (mode === "deny") {
            return jsonResp(403, {
              ok: false,
              error: { code: "permission-denied", message: "Reader lacks grant for secret.bin." },
            });
          }
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(new DOMException("Aborted", "AbortError"));
            });
          });
        }
        return jsonResp(200, { ok: true, items: [], providers: [] });
      }),
    );

    render(<App />);

    // Open Library -> Files
    const libraryBtn = await screen.findByTestId("sidebar-library");
    fireEvent.click(libraryBtn);

    const exportBtn = await screen.findByRole("button", { name: /Export copy/i });
    fireEvent.click(exportBtn);

    // Denial surfaces an explicit error alert and never reports success
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Reader lacks grant for secret.bin.");
    expect(document.body.textContent).not.toContain("Verified download ready");
    expect(document.body.textContent).not.toContain("Exported secret.bin");

    // Switch to hanging download and click Cancel export
    mode = "hang";
    fireEvent.click(screen.getByRole("button", { name: /Export copy/i }));
    const cancelBtn = await screen.findByTestId("cancel-export-btn");
    fireEvent.click(cancelBtn);

    await waitFor(() => {
      expect(screen.getByTestId("file-export-status").textContent).toContain("Export cancelled");
    });
    expect(document.body.textContent).not.toContain("Exported secret.bin");
  });
});
