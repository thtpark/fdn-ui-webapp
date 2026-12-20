import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionSnapshot, JSONObject, ReadQuery } from "../shared/types";
import { queryKey } from "../shared/commands";
import { AppProvider } from "../src/state/AppContext";
import { MarkdownContent } from "../src/components/MarkdownContent";
import { App } from "../src/App";

const ACTOR_A = "agent_11111111111111111111111111111111";
const ACTOR_B = "agent_22222222222222222222222222222222";
const PROJECT_ID = "project_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TASK_ID = "task_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

const FILE_VALID_PNG = "file_0123456789abcdef0123456789abcdef";
const FILE_PRIVATE_A = "file_aaaa1111222233334444555566667777";
const FILE_DENIED = "file_bbbb1111222233334444555566667777";
const FILE_OVERSIZED = "file_cccc1111222233334444555566667777";
const FILE_CORRUPT = "file_dddd1111222233334444555566667777";
const FILE_UNSUPPORTED = "file_eeee1111222233334444555566667777";
const FILE_SVG_200 = "file_ffff1111222233334444555566667777";
const FILE_REVOCABLE = "file_99991111222233334444555566667777";
const FILE_SLOW_RACE = "file_88881111222233334444555566667777";
const FILE_UNSUPPORTED_JPEG = "file_77771111222233334444555566667777";
const FILE_UNSUPPORTED_WEBP = "file_66661111222233334444555566667777";
const FILE_DISGUISED_JPEG = "file_55551111222233334444555566667777";
const FILE_JPEG_200 = "file_44441111222233334444555566667777";
const FILE_WEBP_200 = "file_33331111222233334444555566667777";

// Minimal valid 1x1 PNG bytes
const TINY_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0xf8, 0xcf, 0xc0, 0xf0,
  0x1f, 0x00, 0x05, 0x00, 0x01, 0xff, 0x89, 0x99,
  0x3d, 0x1d, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45,
  0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

function makeSnapshot(actorId: string, name: string, generation: number): ConnectionSnapshot {
  return {
    connected: true,
    preview: false,
    settings: { executable: "/usr/bin/agent-cli", configuration: `/tmp/${actorId}.json` },
    availableCommands: ["file", "files", "fileChunk", "task", "discussion", "rooms"],
    unresolvedCount: 0,
    actor: {
      raw: { id: actorId, name, mode: "manual", founder: actorId === ACTOR_A, active: true },
      id: actorId,
      name,
      mode: "manual",
      revision: 1,
      founder: actorId === ACTOR_A,
      active: true,
    },
    binding: {
      instance_id: "inst_test",
      agent_id: actorId,
      device_id: `dev_${actorId}`,
      generation,
    },
  };
}

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  public onopen: (() => void) | null = null;
  public onmessage: ((ev: { data: string }) => void) | null = null;
  public onclose: (() => void) | null = null;

  constructor(public readonly url: string) {
    MockWebSocket.instances.push(this);
  }

  emit(payload: unknown) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  close() {}
}

type PreviewHandler = (
  fileId: string,
  url: URL,
  init?: RequestInit,
) => Promise<Response> | Response;

function makeJsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ "content-type": "application/json; charset=utf-8" }),
    json: async () => body,
    blob: async () => new Blob([JSON.stringify(body)], { type: "application/json" }),
  } as unknown as Response;
}

function makeBinaryResponse(status: number, contentType: string, bytes: Uint8Array): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ "content-type": contentType }),
    json: async () => {
      throw new Error("not json");
    },
    blob: async () =>
      new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer], {
        type: contentType,
      }),
  } as unknown as Response;
}

describe("MarkdownContent inline shared image previews", () => {
  const createdUrls: string[] = [];
  const revokedUrls: string[] = [];
  const previewRequests: string[] = [];
  let urlCounter = 0;

  let origCreateObjectURL: typeof URL.createObjectURL | undefined;
  let origRevokeObjectURL: typeof URL.revokeObjectURL | undefined;
  let origWebSocket: typeof globalThis.WebSocket | undefined;

  beforeEach(() => {
    createdUrls.length = 0;
    revokedUrls.length = 0;
    previewRequests.length = 0;
    urlCounter = 0;
    MockWebSocket.instances = [];

    origCreateObjectURL = URL.createObjectURL;
    origRevokeObjectURL = URL.revokeObjectURL;
    origWebSocket = globalThis.WebSocket;

    URL.createObjectURL = vi.fn(() => {
      const url = `blob:mock-preview-${++urlCounter}`;
      createdUrls.push(url);
      return url;
    });
    URL.revokeObjectURL = vi.fn((url: string) => {
      revokedUrls.push(url);
    });
    vi.stubGlobal("WebSocket", MockWebSocket);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    if (origCreateObjectURL) URL.createObjectURL = origCreateObjectURL;
    if (origRevokeObjectURL) URL.revokeObjectURL = origRevokeObjectURL;
    if (origWebSocket) vi.stubGlobal("WebSocket", origWebSocket);
    window.location.hash = "";
  });

  function installFetchMock(opts: {
    initialSnapshot: ConnectionSnapshot;
    initialFiles?: JSONObject[];
    discussionItems?: JSONObject[];
    onPreview: PreviewHandler;
  }) {
    let currentSnapshot = opts.initialSnapshot;
    const filesList = opts.initialFiles ?? [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const rawUrl = String(input);

      if (rawUrl.startsWith("/api/files/")) {
        previewRequests.push(rawUrl);
        const parsed = new URL(rawUrl, "http://127.0.0.1");
        const match = /^\/api\/files\/([^/]+)\/preview$/.exec(parsed.pathname);
        const fileId = match ? decodeURIComponent(match[1]) : "";
        return opts.onPreview(fileId, parsed, init);
      }

      if (rawUrl === "/api/connection") {
        return makeJsonResponse(200, { ok: true, snapshot: currentSnapshot });
      }
      if (rawUrl === "/api/subscriptions") {
        return makeJsonResponse(200, { ok: true });
      }
      if (rawUrl === "/api/proposals" || rawUrl === "/api/saved-filters" || rawUrl === "/api/chats") {
        return makeJsonResponse(200, { ok: true, items: [] });
      }
      if (rawUrl === "/api/chat/providers") {
        return makeJsonResponse(200, { ok: true, providers: [] });
      }
      if (rawUrl.startsWith("/api/drafts")) {
        return makeJsonResponse(200, { ok: true, draft: null });
      }
      if (rawUrl === "/api/query") {
        const q = JSON.parse(String(init?.body ?? "{}")) as ReadQuery;
        let data: unknown = { items: [] };
        switch (q.kind) {
          case "agents":
            data = {
              items: [
                { id: ACTOR_A, name: "Founder", mode: "manual", founder: true, active: true },
                { id: ACTOR_B, name: "Delegate", mode: "manual", founder: false, active: true },
              ],
            };
            break;
          case "projects":
            data = { items: [{ id: PROJECT_ID, name: "Foundation Web" }] };
            break;
          case "files":
            data = { items: filesList };
            break;
          case "tasks":
            data = {
              items: [
                {
                  id: TASK_ID,
                  project_id: PROJECT_ID,
                  title: "Image rendering task",
                  description: "Verify inline images in comments.",
                  acceptance_criteria: "Render valid PNGs.",
                  status: "todo",
                  priority: 2,
                  importance: 2,
                  assignee_id: ACTOR_A,
                  revision: 1,
                  created_at: 1797600000,
                  updated_at: 1797600000,
                },
              ],
            };
            break;
          case "task":
            data = {
              id: TASK_ID,
              project_id: PROJECT_ID,
              title: "Image rendering task",
              description: "Verify inline images in comments.",
              acceptance_criteria: "Render valid PNGs.",
              status: "todo",
              priority: 2,
              importance: 2,
              assignee_id: ACTOR_A,
              revision: 1,
              created_at: 1797600000,
              updated_at: 1797600000,
            };
            break;
          case "discussion":
            data = { items: opts.discussionItems ?? [] };
            break;
          case "taskSummary":
            data = { todo: 1 };
            break;
          default:
            data = { items: [] };
            break;
        }
        return makeJsonResponse(200, { ok: true, response: { data, warnings: [] } });
      }
      return makeJsonResponse(200, { ok: true });
    });

    vi.stubGlobal("fetch", fetchMock);
    return {
      fetchMock,
      setSnapshot(next: ConnectionSnapshot) {
        currentSnapshot = next;
      },
    };
  }

  it("renders valid shared PNGs inline (standalone, in-paragraph, list) via blob URLs and ignores spoofed preview_url", async () => {
    installFetchMock({
      initialSnapshot: makeSnapshot(ACTOR_A, "Founder", 1),
      initialFiles: [
        {
          id: FILE_VALID_PNG,
          name: "chart.png",
          media_type: "image/png",
          size: TINY_PNG_BYTES.length,
          state: "ready",
          revision: 1,
          // Even if an older payload included a fake preview_url, it must never be used
          preview_url: "https://evil.example/spoofed.png",
        },
      ],
      onPreview: (fileId) => {
        if (fileId === FILE_VALID_PNG) {
          return makeBinaryResponse(200, "image/png", TINY_PNG_BYTES);
        }
        return makeJsonResponse(404, { ok: false, error: { reason: "unavailable" } });
      },
    });

    const markdown = [
      `![Standalone Chart](foundation-file://${FILE_VALID_PNG})`,
      `Inline check: ![Inline Arch](foundation-file://${FILE_VALID_PNG}) looks good.`,
      `- List item ![List Shot](foundation-file://${FILE_VALID_PNG})`,
    ].join("\n\n");

    const { unmount } = render(
      <AppProvider>
        <MarkdownContent text={markdown} attachments={[FILE_VALID_PNG]} />
      </AppProvider>,
    );

    await waitFor(() => {
      const imgs = screen.getAllByTestId("shared-markdown-image-img");
      expect(imgs).toHaveLength(3);
      for (const img of imgs) {
        expect(img.getAttribute("src")).toBe("blob:mock-preview-1");
        expect(img.getAttribute("src")).not.toContain("evil.example");
      }
    });

    // All 3 consumers share one ref-counted authorized fetch for the same actor scope
    expect(previewRequests).toHaveLength(1);
    expect(previewRequests[0]).toContain(`/api/files/${FILE_VALID_PNG}/preview`);
    expect(previewRequests[0]).toContain(`actor=${ACTOR_A}`);

    // Unmounting revokes the blob URL cleanly
    unmount();
    expect(revokedUrls).toContain("blob:mock-preview-1");
  });

  it("extracts FileReference object attachments in TaskWorkspace comments so valid PNGs render inline", async () => {
    window.location.hash = `#/tasks?task=${TASK_ID}`;
    installFetchMock({
      initialSnapshot: makeSnapshot(ACTOR_A, "Founder", 1),
      initialFiles: [
        {
          id: FILE_VALID_PNG,
          name: "evidence.png",
          media_type: "image/png",
          size: TINY_PNG_BYTES.length,
          state: "ready",
          revision: 1,
        },
      ],
      discussionItems: [
        {
          id: "comment_11112222333344445555666677778888",
          kind: "comment",
          author_id: ACTOR_A,
          body: `Evidence attached:\n\n![Evidence PNG](foundation-file://${FILE_VALID_PNG})`,
          attachments: [
            {
              id: FILE_VALID_PNG,
              name: "evidence.png",
              media_type: "image/png",
              size: TINY_PNG_BYTES.length,
              sha256: "0".repeat(64),
            },
          ],
          created_at: 1797600100,
        },
      ],
      onPreview: (fileId) => {
        if (fileId === FILE_VALID_PNG) {
          return makeBinaryResponse(200, "image/png", TINY_PNG_BYTES);
        }
        return makeJsonResponse(404, { ok: false, error: { reason: "unavailable" } });
      },
    });

    render(<App />);

    await waitFor(() => {
      const img = screen.getByTestId("shared-markdown-image-img");
      expect(img.getAttribute("data-file-id")).toBe(FILE_VALID_PNG);
      expect(img.getAttribute("src")).toMatch(/^blob:mock-preview-/);
    });
  });

  it("blocks external URLs, local paths, file://, data:, code blocks, invalid IDs, and unattached files without fetching", async () => {
    installFetchMock({
      initialSnapshot: makeSnapshot(ACTOR_A, "Founder", 1),
      onPreview: () => makeBinaryResponse(200, "image/png", TINY_PNG_BYTES),
    });

    const markdown = [
      "![External](https://attacker.example/pixel.png)",
      "![Local](/etc/passwd)",
      "![FileScheme](file:///tmp/secret.png)",
      "![DataUri](data:image/png;base64,iVBORw0KGgo=)",
      "![Traversal](foundation-file://../etc/passwd)",
      `![Unattached](foundation-file://${FILE_PRIVATE_A})`,
      "Inline code: `![InCode](foundation-file://" + FILE_VALID_PNG + ")`",
      "```markdown",
      `![Fenced](foundation-file://${FILE_VALID_PNG})`,
      "```",
    ].join("\n\n");

    render(
      <AppProvider>
        <MarkdownContent text={markdown} attachments={[FILE_VALID_PNG]} />
      </AppProvider>,
    );

    await waitFor(() => {
      expect(screen.getAllByTestId("non-foundation-image-fallback").length).toBeGreaterThanOrEqual(4);
      const fallbacks = screen.getAllByTestId("shared-markdown-image-fallback");
      const reasons = fallbacks.map((el) => el.getAttribute("data-fallback-reason"));
      expect(reasons).toContain("invalid-reference");
      expect(reasons).toContain("unattached");
    });

    expect(screen.queryAllByTestId("shared-markdown-image-img")).toHaveLength(0);
    expect(document.querySelectorAll("img")).toHaveLength(0);
    expect(previewRequests).toHaveLength(0);
  });

  it("renders safe non-disclosing fallbacks for denied, oversized, corrupt, unsupported, SVG-200, and browser decode error", async () => {
    installFetchMock({
      initialSnapshot: makeSnapshot(ACTOR_A, "Founder", 1),
      onPreview: (fileId) => {
        switch (fileId) {
          case FILE_DENIED:
            return makeJsonResponse(403, {
              ok: false,
              error: { code: "permission-denied", reason: "denied", message: "Access denied" },
            });
          case FILE_OVERSIZED:
            return makeJsonResponse(413, {
              ok: false,
              error: { code: "invalid", reason: "oversized", message: "Too large" },
            });
          case FILE_CORRUPT:
            return makeJsonResponse(422, {
              ok: false,
              error: { code: "invalid", reason: "corrupt", message: "Corrupt PNG" },
            });
          case FILE_UNSUPPORTED:
            return makeJsonResponse(415, {
              ok: false,
              error: { code: "invalid", reason: "unsupported", message: "Unsupported type" },
            });
          case FILE_SVG_200:
            // Client defense-in-depth: even if server returned 200 image/svg+xml, reject it
            return makeBinaryResponse(
              200,
              "image/svg+xml",
              new TextEncoder().encode("<svg><script>alert(1)</script></svg>"),
            );
          case FILE_VALID_PNG:
            return makeBinaryResponse(200, "image/png", TINY_PNG_BYTES);
          default:
            return makeJsonResponse(404, { ok: false, error: { reason: "unavailable" } });
        }
      },
    });

    const markdown = [
      `![Denied](foundation-file://${FILE_DENIED})`,
      `![Oversized](foundation-file://${FILE_OVERSIZED})`,
      `![Corrupt](foundation-file://${FILE_CORRUPT})`,
      `![Unsupported](foundation-file://${FILE_UNSUPPORTED})`,
      `![SvgDefense](foundation-file://${FILE_SVG_200})`,
      `![DecodeErrorTarget](foundation-file://${FILE_VALID_PNG})`,
    ].join("\n\n");

    render(
      <AppProvider>
        <MarkdownContent text={markdown} />
      </AppProvider>,
    );

    await waitFor(() => {
      const fallbacks = screen.getAllByTestId("shared-markdown-image-fallback");
      expect(fallbacks).toHaveLength(5);
      const reasons = fallbacks.map((el) => el.getAttribute("data-fallback-reason"));
      expect(reasons).toEqual(["denied", "oversized", "corrupt", "unsupported", "unsupported"]);
    });

    // Only FILE_VALID_PNG produced an <img> and blob URL (not SVG-200!)
    const img = screen.getByTestId("shared-markdown-image-img");
    expect(img.getAttribute("data-file-id")).toBe(FILE_VALID_PNG);
    const createdUrl = img.getAttribute("src")!;
    expect(createdUrls).toEqual([createdUrl]);

    // Simulate browser image decode error: revokes blob URL and replaces with corrupt fallback
    fireEvent.error(img);

    await waitFor(() => {
      expect(screen.queryAllByTestId("shared-markdown-image-img")).toHaveLength(0);
      expect(screen.getAllByTestId("shared-markdown-image-fallback")).toHaveLength(6);
    });
    expect(revokedUrls).toContain(createdUrl);
    expect(document.body.textContent).not.toContain("<script>");
  });

  it("renders safe Markdown fallbacks for rejected JPEG and WebP fixtures (HTTP 415/422 and client Content-Type guard) alongside a valid PNG control", async () => {
    const corruptJpegBytes = new Uint8Array([
      0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x08, 0x00, 0x0a, 0x03,
      0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
      0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x12, 0x34,
      0xff, 0xd9,
    ]);
    const corruptWebpBytes = new TextEncoder().encode("RIFF\x15\x00\x00\x00WEBPVP8L\x09\x00\x00\x00/12345678");

    installFetchMock({
      initialSnapshot: makeSnapshot(ACTOR_A, "Founder", 1),
      onPreview: (fileId) => {
        switch (fileId) {
          case FILE_VALID_PNG:
            return makeBinaryResponse(200, "image/png", TINY_PNG_BYTES);
          case FILE_UNSUPPORTED_JPEG:
            return makeJsonResponse(415, {
              ok: false,
              error: {
                code: "invalid",
                reason: "unsupported",
                message: "File type is not supported for inline image preview.",
              },
            });
          case FILE_UNSUPPORTED_WEBP:
            return makeJsonResponse(415, {
              ok: false,
              error: {
                code: "invalid",
                reason: "unsupported",
                message: "File type is not supported for inline image preview.",
              },
            });
          case FILE_DISGUISED_JPEG:
            return makeJsonResponse(422, {
              ok: false,
              error: {
                code: "invalid",
                reason: "corrupt",
                message: "PNG signature or header is invalid.",
              },
            });
          case FILE_JPEG_200:
            // Client defense-in-depth: reject unallowlisted image/jpeg even on HTTP 200
            return makeBinaryResponse(200, "image/jpeg", corruptJpegBytes);
          case FILE_WEBP_200:
            // Client defense-in-depth: reject unallowlisted image/webp even on HTTP 200
            return makeBinaryResponse(200, "image/webp", corruptWebpBytes);
          default:
            return makeJsonResponse(404, { ok: false, error: { reason: "unavailable" } });
        }
      },
    });

    const markdown = [
      `![Control PNG](foundation-file://${FILE_VALID_PNG})`,
      `![Unsupported JPEG](foundation-file://${FILE_UNSUPPORTED_JPEG})`,
      `![Unsupported WebP](foundation-file://${FILE_UNSUPPORTED_WEBP})`,
      `![Disguised JPEG](foundation-file://${FILE_DISGUISED_JPEG})`,
      `![Client Guard JPEG](foundation-file://${FILE_JPEG_200})`,
      `![Client Guard WebP](foundation-file://${FILE_WEBP_200})`,
    ].join("\n\n");

    render(
      <AppProvider>
        <MarkdownContent text={markdown} />
      </AppProvider>,
    );

    await waitFor(() => {
      const imgs = screen.getAllByTestId("shared-markdown-image-img");
      expect(imgs).toHaveLength(1);
      expect(imgs[0].getAttribute("data-file-id")).toBe(FILE_VALID_PNG);

      const fallbacks = screen.getAllByTestId("shared-markdown-image-fallback");
      expect(fallbacks).toHaveLength(5);
      expect(fallbacks.map((el) => el.getAttribute("data-fallback-reason"))).toEqual([
        "unsupported",
        "unsupported",
        "corrupt",
        "unsupported",
        "unsupported",
      ]);
    });

    // Only the valid PNG control received an <img> and blob: URL
    expect(document.querySelectorAll("img")).toHaveLength(1);
    expect(createdUrls).toHaveLength(1);
    expect(document.body.textContent).not.toContain("WEBPVP8L");
    expect(document.body.textContent).not.toContain("RIFF");
  });

  it("revokes blob URL and switches to denied fallback immediately when a live files snapshot removes a revoked file", async () => {
    let revoked = false;
    installFetchMock({
      initialSnapshot: makeSnapshot(ACTOR_A, "Founder", 1),
      initialFiles: [
        {
          id: FILE_REVOCABLE,
          name: "revocable.png",
          media_type: "image/png",
          size: TINY_PNG_BYTES.length,
          state: "ready",
          revision: 1,
        },
      ],
      onPreview: (fileId) => {
        if (fileId === FILE_REVOCABLE && !revoked) {
          return makeBinaryResponse(200, "image/png", TINY_PNG_BYTES);
        }
        return makeJsonResponse(403, {
          ok: false,
          error: { code: "permission-denied", reason: "denied", message: "Access revoked" },
        });
      },
    });

    render(
      <AppProvider>
        <MarkdownContent text={`![Revocable](foundation-file://${FILE_REVOCABLE})`} />
      </AppProvider>,
    );

    let firstBlobUrl = "";
    await waitFor(() => {
      const img = screen.getByTestId("shared-markdown-image-img");
      firstBlobUrl = img.getAttribute("src") ?? "";
      expect(firstBlobUrl).toMatch(/^blob:mock-preview-/);
    });

    // Revoke access on server and push live observer update removing FILE_REVOCABLE from files list
    revoked = true;
    const ws = MockWebSocket.instances[MockWebSocket.instances.length - 1];
    expect(ws).toBeDefined();
    act(() => {
      ws.emit({
        type: "observation",
        event: {
          type: "snapshot",
          queryKey: queryKey({ kind: "files" }),
          response: { data: { items: [] }, warnings: [] },
        },
      });
    });

    await waitFor(() => {
      expect(screen.queryAllByTestId("shared-markdown-image-img")).toHaveLength(0);
      const fallback = screen.getByTestId("shared-markdown-image-fallback");
      expect(fallback.getAttribute("data-fallback-reason")).toBe("denied");
    });
    expect(revokedUrls).toContain(firstBlobUrl);
  });

  it("prevents actor changes from reusing prior previews and discards slow in-flight reads from the previous actor", async () => {
    let resolveSlowFetch!: (res: Response) => void;
    const slowFetchPromise = new Promise<Response>((resolve) => {
      resolveSlowFetch = resolve;
    });
    let slowFetchStarted = false;

    const mock = installFetchMock({
      initialSnapshot: makeSnapshot(ACTOR_A, "Founder", 1),
      initialFiles: [
        {
          id: FILE_PRIVATE_A,
          name: "private-a.png",
          media_type: "image/png",
          size: TINY_PNG_BYTES.length,
          state: "ready",
          revision: 1,
        },
      ],
      onPreview: (fileId, url) => {
        const requestedActor = url.searchParams.get("actor");
        if (fileId === FILE_SLOW_RACE && requestedActor === ACTOR_A) {
          slowFetchStarted = true;
          return slowFetchPromise;
        }
        if (requestedActor === ACTOR_A && fileId === FILE_PRIVATE_A) {
          return makeBinaryResponse(200, "image/png", TINY_PNG_BYTES);
        }
        return makeJsonResponse(403, {
          ok: false,
          error: { code: "permission-denied", reason: "denied", message: "Access denied" },
        });
      },
    });

    render(
      <AppProvider>
        <MarkdownContent
          text={[
            `![PrivateA](foundation-file://${FILE_PRIVATE_A})`,
            `![SlowRace](foundation-file://${FILE_SLOW_RACE})`,
          ].join("\n\n")}
        />
      </AppProvider>,
    );

    // Wait for Actor A's private image to render AND the slow fetch to be in flight
    let actorABlobUrl = "";
    await waitFor(() => {
      const img = screen.getByTestId("shared-markdown-image-img");
      expect(img.getAttribute("data-file-id")).toBe(FILE_PRIVATE_A);
      actorABlobUrl = img.getAttribute("src") ?? "";
      expect(actorABlobUrl).toMatch(/^blob:mock-preview-/);
      expect(slowFetchStarted).toBe(true);
    });

    // Switch connected actor to Actor B via connection_snapshot
    const actorBSnapshot = makeSnapshot(ACTOR_B, "Delegate", 2);
    mock.setSnapshot(actorBSnapshot);
    const ws = MockWebSocket.instances[MockWebSocket.instances.length - 1];
    act(() => {
      ws.emit({ type: "connection_snapshot", snapshot: actorBSnapshot });
    });

    // Immediately after actor switch: Actor A's blob URL is revoked and never shown to Actor B
    expect(revokedUrls).toContain(actorABlobUrl);

    // Now resolve Actor A's stale slow fetch AFTER the actor switched to Actor B
    await act(async () => {
      resolveSlowFetch(makeBinaryResponse(200, "image/png", TINY_PNG_BYTES));
      await Promise.resolve();
    });

    // Actor B must see denied fallbacks for both files and ZERO <img> elements
    await waitFor(() => {
      const fallbacks = screen.getAllByTestId("shared-markdown-image-fallback");
      expect(fallbacks).toHaveLength(2);
      for (const fb of fallbacks) {
        expect(fb.getAttribute("data-fallback-reason")).toBe("denied");
      }
    });
    expect(screen.queryAllByTestId("shared-markdown-image-img")).toHaveLength(0);
    expect(document.querySelectorAll("img")).toHaveLength(0);
    // Verify Actor B issued its own actor-bound requests rather than reusing Actor A's cache
    expect(previewRequests.some((u) => u.includes(`actor=${ACTOR_B}`))).toBe(true);
  });
});
