import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectionSnapshot, JSONObject, ReadQuery } from "../shared/types";
import { App } from "../src/App";

const ACTOR_ID = "agent_11111111111111111111111111111111";
const PROJECT_MAIN = "project_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const PROJECT_EMPTY = "project_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

const REPO_1 = "repository_00000000000000000000000000000001";
const REPO_2 = "repository_00000000000000000000000000000002";
const REPO_3 = "repository_00000000000000000000000000000003";
const REPO_DENIED = "repository_dddddddddddddddddddddddddddddddd";

const PROD_1 = "product_00000000000000000000000000000001";
const PROD_2 = "product_00000000000000000000000000000002";
const PROD_3_EMPTY = "product_00000000000000000000000000000003";

const BUILD_OK = "build_00000000000000000000000000000001";
const BUILD_DENIED = "build_dddddddddddddddddddddddddddddddd";
const BUILD_MISSING = "build_99999999999999999999999999999999";

const REL_1 = "release_00000000000000000000000000000001";
const REL_2 = "release_00000000000000000000000000000002";
const REL_3 = "release_00000000000000000000000000000003";

function makeSnapshot(
  mode: "ai" | "manual" = "ai",
  actorId = ACTOR_ID,
  name = "ObserverAgent",
  deviceId = "dev_observer_1",
): ConnectionSnapshot {
  return {
    connected: true,
    preview: false,
    settings: { executable: "/usr/bin/agent-cli", configuration: "" },
    availableCommands: ["repository", "software", "build", "release", "observe"],
    unresolvedCount: 0,
    binding: {
      instance_id: "inst_delivery_test",
      agent_id: actorId,
      device_id: deviceId,
      generation: 1,
    },
    actor: {
      raw: { id: actorId, name, mode, founder: false, active: true },
      id: actorId,
      name,
      mode,
      revision: 1,
      founder: false,
      active: true,
    },
  };
}

function makeRepositories(): JSONObject[] {
  return [
    {
      id: REPO_1,
      project_id: PROJECT_MAIN,
      name: "alpha-repo",
      description: "First hosted repository",
      default_branch: "main",
      public: true,
      revision: 2,
      created_by: ACTOR_ID,
      created_at: 1797600100,
      refs: [
        {
          name: "refs/heads/main",
          commit: "1111111111111111111111111111111111111111",
          artifact_id: "artifact_11111111111111111111111111111111",
        },
      ],
    },
    {
      id: REPO_2,
      project_id: PROJECT_MAIN,
      name: "beta-repo",
      description: "Second hosted repository",
      default_branch: "main",
      public: false,
      revision: 1,
      created_by: ACTOR_ID,
      created_at: 1797600200,
      refs: [],
    },
    {
      id: REPO_3,
      project_id: PROJECT_MAIN,
      name: "gamma-repo",
      description: "Third hosted repository on page 2",
      default_branch: "main",
      public: true,
      revision: 1,
      created_by: ACTOR_ID,
      created_at: 1797600300,
      refs: [],
    },
  ];
}

function makeProducts(): JSONObject[] {
  return [
    {
      id: PROD_1,
      project_id: PROJECT_MAIN,
      repository_id: REPO_1,
      name: "alpha-cli",
      kind: "cli",
      provenance: "internal",
      recipe_path: "recipe.json",
      capabilities: ["check"],
      license: "MIT",
      revision: 1,
      created_by: ACTOR_ID,
      created_at: 1797600150,
    },
    {
      id: PROD_2,
      project_id: PROJECT_MAIN,
      repository_id: REPO_2,
      name: "beta-service",
      kind: "service",
      provenance: "internal",
      recipe_paths: { "linux/amd64": "recipes/linux.json" },
      capabilities: ["serve"],
      license: "Apache-2.0",
      revision: 2,
      created_by: ACTOR_ID,
      created_at: 1797600250,
    },
    {
      id: PROD_3_EMPTY,
      project_id: PROJECT_MAIN,
      repository_id: REPO_3,
      name: "gamma-unreleased",
      kind: "cli",
      provenance: "internal",
      recipe_path: "recipe.json",
      capabilities: [],
      license: "MIT",
      revision: 1,
      created_by: ACTOR_ID,
      created_at: 1797600350,
    },
  ];
}

function makeBuild(): JSONObject {
  return {
    id: BUILD_OK,
    product_id: PROD_1,
    task_id: "task_11111111111111111111111111111111",
    spec_generation: 3,
    source: {
      repository_id: REPO_1,
      commit: "1111111111111111111111111111111111111111",
      product_id: PROD_1,
    },
    recipe: {
      format_version: 1,
      version: "0.2.0",
      platform: "linux/amd64",
      timeout_seconds: 60,
      steps: [{ args: ["sh", "-c", "echo build"] }],
      outputs: [{ path: "bin/alpha", mode: 493 }],
      dependencies: [],
      profile: "release",
    },
    recipe_sha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    state: "prepared",
    created_by: ACTOR_ID,
    created_at: 1797600400,
  };
}

function makeReleases(): JSONObject[] {
  return [
    {
      id: REL_1,
      manifest: {
        format_version: 1,
        instance_id: "inst_test",
        release_id: REL_1,
        product_id: PROD_1,
        project_id: PROJECT_MAIN,
        kind: "cli",
        version: "0.1.0",
        revision: 1,
        source: {
          repository_id: REPO_1,
          commit: "1111111111111111111111111111111111111111",
        },
        platforms: [
          {
            platform: "linux/amd64",
            artifact_id: "artifact_rel1",
            sha256: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            size: 4096,
            profile: "release",
            payloads: [],
            dependencies: [],
          },
        ],
        created_at: 1797600500,
      },
      key_id: "distkey_test_1",
      signature: "sig_rel1",
      build_ids: [BUILD_OK],
      created_by: ACTOR_ID,
      revoked: true,
    },
    {
      id: REL_2,
      manifest: {
        format_version: 1,
        instance_id: "inst_test",
        release_id: REL_2,
        product_id: PROD_1,
        project_id: PROJECT_MAIN,
        kind: "cli",
        version: "0.2.0",
        revision: 2,
        source: {
          repository_id: REPO_1,
          commit: "1111111111111111111111111111111111111111",
        },
        platforms: [],
        created_at: 1797600600,
      },
      key_id: "distkey_test_1",
      signature: "sig_rel2",
      build_ids: [BUILD_OK],
      created_by: ACTOR_ID,
      revoked: false,
    },
    {
      id: REL_3,
      manifest: {
        format_version: 1,
        instance_id: "inst_test",
        release_id: REL_3,
        product_id: PROD_1,
        project_id: PROJECT_MAIN,
        kind: "cli",
        version: "0.3.0",
        revision: 3,
        source: {
          repository_id: REPO_1,
          commit: "1111111111111111111111111111111111111111",
        },
        platforms: [],
        created_at: 1797600700,
      },
      key_id: "distkey_test_1",
      signature: "sig_rel3",
      build_ids: [BUILD_OK],
      created_by: ACTOR_ID,
      revoked: false,
    },
  ];
}

function paginate<T>(items: T[], limit: number | undefined, cursor: string | undefined) {
  const size = limit ?? 50;
  const offset = cursor ? Number.parseInt(cursor, 10) || 0 : 0;
  const slice = items.slice(offset, offset + size);
  return {
    items: slice,
    next_cursor: offset + size < items.length ? String(offset + size) : undefined,
  };
}

function setupMockBackend(opts: { denyRepoList?: boolean; mode?: "ai" | "manual" } = {}) {
  const snapshot = makeSnapshot(opts.mode ?? "ai");
  const repos = makeRepositories();
  const products = makeProducts();
  const build = makeBuild();
  const releases = makeReleases();

  const queries: ReadQuery[] = [];
  const mutations: unknown[] = [];

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;

    if (url === "/api/connection") {
      return { ok: true, status: 200, json: async () => ({ ok: true, snapshot }) };
    }
    if (url === "/api/subscriptions") {
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    if (
      url === "/api/proposals" ||
      url === "/api/saved-filters" ||
      url === "/api/chat/conversations"
    ) {
      return { ok: true, status: 200, json: async () => ({ ok: true, items: [] }) };
    }
    if (url === "/api/chat/providers") {
      return { ok: true, status: 200, json: async () => ({ ok: true, providers: [] }) };
    }
    if (url.startsWith("/api/drafts")) {
      return { ok: true, status: 200, json: async () => ({ ok: true, draft: null }) };
    }
    if (url === "/api/mutate") {
      mutations.push(body);
      return {
        ok: false,
        status: 403,
        json: async () => ({
          ok: false,
          error: { code: "permission-denied", message: "Unexpected write in read-only test." },
        }),
      };
    }
    if (url === "/api/query") {
      const q = body as ReadQuery;
      queries.push(q);
      switch (q.kind) {
        case "agents":
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              response: {
                data: { items: [{ id: ACTOR_ID, name: "ObserverAgent", active: true, mode: "ai" }] },
                warnings: [],
              },
            }),
          };
        case "projects":
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              response: {
                data: {
                  items: [
                    { id: PROJECT_MAIN, name: "Delivery Project" },
                    { id: PROJECT_EMPTY, name: "Empty Project" },
                  ],
                },
                warnings: [],
              },
            }),
          };
        case "repositories": {
          if (opts.denyRepoList) {
            return {
              ok: false,
              status: 403,
              json: async () => ({
                ok: false,
                error: {
                  code: "permission-denied",
                  message: "actor is not permitted to list repositories",
                  retryable: false,
                },
              }),
            };
          }
          const filtered = q.project ? repos.filter((r) => r.project_id === q.project) : repos;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              response: { data: paginate(filtered, q.limit, q.cursor), warnings: [] },
            }),
          };
        }
        case "repository": {
          if (q.id === REPO_DENIED) {
            return {
              ok: false,
              status: 403,
              json: async () => ({
                ok: false,
                error: {
                  code: "permission-denied",
                  message: "source and registry bytes require current owning-project authority or assignment",
                  retryable: false,
                },
              }),
            };
          }
          const found = repos.find((r) => r.id === q.id);
          if (!found) {
            return {
              ok: false,
              status: 404,
              json: async () => ({
                ok: false,
                error: { code: "not-found", message: `Repository ${q.id} not found.` },
              }),
            };
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, response: { data: found, warnings: [] } }),
          };
        }
        case "products": {
          const filtered = q.project ? products.filter((p) => p.project_id === q.project) : products;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              response: { data: paginate(filtered, q.limit, q.cursor), warnings: [] },
            }),
          };
        }
        case "product": {
          const found = products.find((p) => p.id === q.id);
          if (!found) {
            return {
              ok: false,
              status: 404,
              json: async () => ({
                ok: false,
                error: { code: "not-found", message: `Product ${q.id} not found.` },
              }),
            };
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, response: { data: found, warnings: [] } }),
          };
        }
        case "build": {
          if (q.id === BUILD_DENIED) {
            return {
              ok: false,
              status: 403,
              json: async () => ({
                ok: false,
                error: {
                  code: "permission-denied",
                  message: "source and registry bytes require current owning-project authority or assignment",
                  retryable: false,
                },
              }),
            };
          }
          if (q.id === BUILD_OK) {
            return {
              ok: true,
              status: 200,
              json: async () => ({ ok: true, response: { data: build, warnings: [] } }),
            };
          }
          return {
            ok: false,
            status: 404,
            json: async () => ({
              ok: false,
              error: { code: "not-found", message: `Build ${q.id} not found.` },
            }),
          };
        }
        case "releases": {
          const filtered = releases.filter(
            (r) => (r.manifest as JSONObject).product_id === q.product,
          );
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              response: { data: paginate(filtered, q.limit, q.cursor), warnings: [] },
            }),
          };
        }
        case "release": {
          const found = releases.find((r) => r.id === q.id);
          if (!found) {
            return {
              ok: false,
              status: 404,
              json: async () => ({
                ok: false,
                error: { code: "not-found", message: `Release ${q.id} not found.` },
              }),
            };
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, response: { data: found, warnings: [] } }),
          };
        }
        default:
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, response: { data: { items: [] }, warnings: [] } }),
          };
      }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  });

  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal(
    "WebSocket",
    class {
      close() {}
    },
  );
  return { queries, mutations, fetchMock };
}

async function openDeliveryView() {
  render(<App />);
  await waitFor(() => expect(screen.getByTestId("sidebar-library")).toBeInTheDocument());
  fireEvent.click(screen.getByTestId("sidebar-library"));
  await waitFor(() => expect(screen.getByTestId("library-nav-delivery")).toBeInTheDocument());
  fireEvent.click(screen.getByTestId("library-nav-delivery"));
  await waitFor(() => expect(screen.getByTestId("delivery-workspace")).toBeInTheDocument());
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("DeliveryWorkspace read-only hosted delivery view", () => {
  it("inspects repositories, products, singular build by ID, and releases with pagination, distinct empty/denied/not-found states, and zero writes", async () => {
    const { queries, mutations } = setupMockBackend({ mode: "ai" });

    await openDeliveryView();
    expect(screen.getByTestId("delivery-readonly-badge")).toHaveTextContent("Read-only");

    // 1. Repositories list & pagination (limit 2 -> Page 1 has alpha+beta, Page 2 has gamma)
    await waitFor(() => expect(screen.getByTestId(`delivery-repo-row-${REPO_1}`)).toBeInTheDocument());
    fireEvent.change(screen.getByTestId("delivery-repo-limit"), { target: { value: "2" } });
    await waitFor(() =>
      expect(screen.getByTestId("delivery-repo-page-info")).toHaveTextContent("Page 1 · 2 records · More pages available"),
    );
    expect(screen.queryByTestId(`delivery-repo-row-${REPO_3}`)).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("delivery-repo-next"));
    await waitFor(() => expect(screen.getByTestId(`delivery-repo-row-${REPO_3}`)).toBeInTheDocument());
    expect(screen.getByTestId("delivery-repo-page-info")).toHaveTextContent("Page 2 · 1 record · End of list");

    fireEvent.click(screen.getByTestId("delivery-repo-prev"));
    await waitFor(() => expect(screen.getByTestId(`delivery-repo-row-${REPO_1}`)).toBeInTheDocument());

    // Empty state for project with no repositories
    fireEvent.change(screen.getByTestId("delivery-repo-project-filter"), {
      target: { value: PROJECT_EMPTY },
    });
    await waitFor(() => expect(screen.getByTestId("delivery-empty-state")).toBeInTheDocument());
    expect(screen.getByTestId("delivery-empty-state")).toHaveAttribute("data-state-variant", "empty");
    expect(screen.queryByTestId("delivery-denied-state")).not.toBeInTheDocument();

    // Denied state on direct private repository ID lookup (distinct from empty)
    fireEvent.change(screen.getByTestId("delivery-repo-id-input"), {
      target: { value: REPO_DENIED },
    });
    fireEvent.submit(screen.getByTestId("delivery-repo-lookup-form"));
    await waitFor(() => expect(screen.getByTestId("delivery-denied-state")).toBeInTheDocument());
    expect(screen.getByTestId("delivery-denied-state")).toHaveAttribute("data-state-variant", "denied");
    expect(screen.getByTestId("delivery-denied-state")).toHaveTextContent("Access denied");
    expect(screen.getByTestId("delivery-denied-state")).toHaveTextContent(
      "source and registry bytes require current owning-project authority or assignment",
    );

    // 2. Products list, pagination, detail & jump to releases
    fireEvent.click(screen.getByTestId("delivery-tab-products"));
    await waitFor(() => expect(screen.getByTestId(`delivery-product-row-${PROD_1}`)).toBeInTheDocument());
    fireEvent.change(screen.getByTestId("delivery-product-limit"), { target: { value: "2" } });
    await waitFor(() =>
      expect(screen.getByTestId("delivery-product-page-info")).toHaveTextContent("Page 1 · 2 records · More pages available"),
    );
    fireEvent.click(screen.getByTestId("delivery-product-next"));
    await waitFor(() => expect(screen.getByTestId(`delivery-product-row-${PROD_3_EMPTY}`)).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("delivery-product-prev"));
    await waitFor(() => expect(screen.getByTestId(`delivery-product-row-${PROD_1}`)).toBeInTheDocument());

    fireEvent.click(screen.getByTestId(`delivery-product-row-${PROD_1}`));
    await waitFor(() => expect(screen.getByTestId("delivery-product-detail")).toBeInTheDocument());
    expect(screen.getByTestId("delivery-product-detail")).toHaveTextContent("alpha-cli");

    // 3. Releases list, pagination, empty state, detail & jump to singular build
    fireEvent.click(screen.getByTestId("delivery-product-view-releases"));
    await waitFor(() => expect(screen.getByTestId(`delivery-release-row-${REL_1}`)).toBeInTheDocument());
    fireEvent.change(screen.getByTestId("delivery-release-limit"), { target: { value: "2" } });
    await waitFor(() =>
      expect(screen.getByTestId("delivery-release-page-info")).toHaveTextContent("Page 1 · 2 records · More pages available"),
    );
    fireEvent.click(screen.getByTestId("delivery-release-next"));
    await waitFor(() => expect(screen.getByTestId(`delivery-release-row-${REL_3}`)).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("delivery-release-prev"));
    await waitFor(() => expect(screen.getByTestId(`delivery-release-row-${REL_1}`)).toBeInTheDocument());

    // Switch to product with 0 releases -> distinct empty state
    fireEvent.change(screen.getByTestId("delivery-release-product-select"), {
      target: { value: PROD_3_EMPTY },
    });
    await waitFor(() => expect(screen.getByTestId("delivery-empty-state")).toBeInTheDocument());
    expect(screen.getByTestId("delivery-empty-state")).toHaveTextContent("No releases found");

    // Switch back to PROD_1, inspect REL_1, and jump to its build via singular `build`
    fireEvent.change(screen.getByTestId("delivery-release-product-select"), {
      target: { value: PROD_1 },
    });
    await waitFor(() => expect(screen.getByTestId(`delivery-release-row-${REL_1}`)).toBeInTheDocument());
    fireEvent.click(screen.getByTestId(`delivery-release-row-${REL_1}`));
    await waitFor(() => expect(screen.getByTestId("delivery-release-detail")).toBeInTheDocument());
    expect(within(screen.getByTestId("delivery-release-detail")).getByText("revoked")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId(`delivery-release-build-${BUILD_OK}`));
    await waitFor(() => expect(screen.getByTestId("delivery-build-detail")).toBeInTheDocument());
    expect(screen.getByTestId("delivery-build-detail")).toHaveTextContent(BUILD_OK);
    expect(screen.getByTestId("delivery-build-detail")).toHaveTextContent("prepared");
    expect(screen.getByTestId("delivery-build-detail")).toHaveTextContent("linux/amd64");

    // 4. Singular build lookup: denied vs not-found must be distinct and never show stale build data
    fireEvent.change(screen.getByTestId("delivery-build-id-input"), {
      target: { value: BUILD_DENIED },
    });
    fireEvent.submit(screen.getByTestId("delivery-build-lookup-form"));
    await waitFor(() => expect(screen.getByTestId("delivery-denied-state")).toBeInTheDocument());
    expect(screen.queryByTestId("delivery-build-detail")).not.toBeInTheDocument();
    expect(screen.queryByTestId("delivery-empty-state")).not.toBeInTheDocument();
    expect(screen.getByTestId("delivery-denied-state")).toHaveTextContent(`Access denied for ${BUILD_DENIED}`);

    fireEvent.change(screen.getByTestId("delivery-build-id-input"), {
      target: { value: BUILD_MISSING },
    });
    fireEvent.submit(screen.getByTestId("delivery-build-lookup-form"));
    await waitFor(() => expect(screen.getByTestId("delivery-not-found-state")).toBeInTheDocument());
    expect(screen.queryByTestId("delivery-denied-state")).not.toBeInTheDocument();

    // Verify strictly read-only & supported queries only (no plural `builds`, zero writes)
    expect(mutations).toHaveLength(0);
    expect(queries.some((q) => (q.kind as string) === "builds")).toBe(false);
    expect(queries.some((q) => q.kind === "build" && q.id === BUILD_OK)).toBe(true);
    expect(queries.some((q) => q.kind === "build" && q.id === BUILD_DENIED)).toBe(true);
  }, 15_000);

  it("shows a distinct denied state (not empty state) when a list query returns permission-denied", async () => {
    const { mutations } = setupMockBackend({ denyRepoList: true });

    await openDeliveryView();
    await waitFor(() => expect(screen.getByTestId("delivery-denied-state")).toBeInTheDocument());
    expect(screen.getByTestId("delivery-denied-state")).toHaveTextContent("Access denied");
    expect(screen.getByTestId("delivery-denied-state")).toHaveTextContent(
      "actor is not permitted to list repositories",
    );
    expect(screen.queryByTestId("delivery-empty-state")).not.toBeInTheDocument();
    expect(mutations).toHaveLength(0);
  });

  it("ignores stale asynchronous permission-denied failures and resets delivery state when switching bindings", async () => {
    const ACTOR_B = "agent_22222222222222222222222222222222";
    const snapA = makeSnapshot("ai", ACTOR_ID, "ActorA", "dev_a");
    const snapB = makeSnapshot("ai", ACTOR_B, "ActorB", "dev_b");
    const repos = makeRepositories();

    let activeActor: "A" | "B" = "A";
    let holdNextRepoList = false;
    let releaseHeldRepoList!: () => void;

    const wsInstances: Array<{ onmessage?: ((ev: { data: string }) => void) | null }> = [];
    class MockWS {
      public onopen: (() => void) | null = null;
      public onmessage: ((ev: { data: string }) => void) | null = null;
      public onclose: (() => void) | null = null;
      constructor() {
        wsInstances.push(this);
        queueMicrotask(() => this.onopen?.());
      }
      close() {}
    }

    const mutations: unknown[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;

      if (url === "/api/connection") {
        return { ok: true, status: 200, json: async () => ({ ok: true, snapshot: snapA }) };
      }
      if (url === "/api/subscriptions") {
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      if (
        url === "/api/proposals" ||
        url === "/api/saved-filters" ||
        url === "/api/chat/conversations"
      ) {
        return { ok: true, status: 200, json: async () => ({ ok: true, items: [] }) };
      }
      if (url === "/api/chat/providers") {
        return { ok: true, status: 200, json: async () => ({ ok: true, providers: [] }) };
      }
      if (url === "/api/mutate") {
        mutations.push(body);
        return { ok: false, status: 403, json: async () => ({ ok: false }) };
      }
      if (url === "/api/query") {
        const q = body as ReadQuery;
        if (q.kind === "repositories") {
          if (holdNextRepoList) {
            holdNextRepoList = false;
            await new Promise<void>((resolve) => {
              releaseHeldRepoList = resolve;
            });
            return {
              ok: false,
              status: 403,
              json: async () => ({
                ok: false,
                error: {
                  code: "permission-denied",
                  message: "stale actor A permission denial",
                  retryable: false,
                },
              }),
            };
          }
          const items = activeActor === "A" ? [repos[0]] : [repos[2]];
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, response: { data: { items }, warnings: [] } }),
          };
        }
        if (q.kind === "projects") {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              response: { data: { items: [{ id: PROJECT_MAIN, name: "Delivery Project" }] }, warnings: [] },
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, response: { data: { items: [] }, warnings: [] } }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    });

    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", MockWS as unknown as typeof WebSocket);

    await openDeliveryView();
    await waitFor(() => expect(screen.getByTestId(`delivery-repo-row-${REPO_1}`)).toBeInTheDocument());

    // Trigger an in-flight repositories refresh as Actor A that will reject with 403 late
    holdNextRepoList = true;
    fireEvent.click(
      within(screen.getByTestId("delivery-workspace")).getByRole("button", { name: /Refresh/i }),
    );

    // Switch identity binding to Actor B before Actor A's failing query returns
    activeActor = "B";
    await act(async () => {
      for (const ws of wsInstances) {
        ws.onmessage?.({ data: JSON.stringify({ type: "connection_snapshot", snapshot: snapB }) });
      }
    });

    await waitFor(() => expect(screen.getByTestId(`delivery-repo-row-${REPO_3}`)).toBeInTheDocument());
    expect(screen.queryByTestId(`delivery-repo-row-${REPO_1}`)).not.toBeInTheDocument();

    // Release Actor A's stale 403 failure after Actor B's repositories are loaded
    await act(async () => {
      releaseHeldRepoList();
    });

    // Actor B's view must remain intact with no stale denied banner from Actor A
    expect(screen.getByTestId(`delivery-repo-row-${REPO_3}`)).toBeInTheDocument();
    expect(screen.queryByTestId("delivery-denied-state")).not.toBeInTheDocument();
    expect(screen.queryByText(/stale actor A permission denial/i)).not.toBeInTheDocument();
    expect(mutations).toHaveLength(0);
  }, 15_000);
});
