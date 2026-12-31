import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  Eye,
  GitBranch,
  Hammer,
  Lock,
  Package,
  PackageOpen,
  RefreshCw,
  Search,
  SearchX,
  ShieldAlert,
  Tag,
} from "lucide-react";
import type { JSONObject, JSONValue, ReadQuery, ResourceState } from "@shared/types";
import { asArray, asBool, asNumber, asObject, asString, extractItems } from "@shared/types";
import { useApp } from "../state/AppContext";
import {
  EntityTimestamp,
  formatBytes,
  JSONInspector,
  StateBadge,
} from "../components/Common";

export type DeliveryTab = "repositories" | "products" | "builds" | "releases";

const PAGE_SIZE_OPTIONS = [2, 5, 10, 25, 50, 100] as const;

export type DeliveryFailureKind = "none" | "denied" | "not-found" | "invalid" | "error";

export function classifyDeliveryFailure(state: ResourceState): DeliveryFailureKind {
  if (!state.failure) return "none";
  if (state.failureCode === "permission-denied" || state.failureCode === "denied") {
    return "denied";
  }
  if (state.failureCode === "not-found") {
    return "not-found";
  }
  if (state.failureCode === "invalid") {
    return "invalid";
  }
  return "error";
}

export function extractNextCursor(value: JSONValue | undefined): string {
  const obj = asObject(value);
  const cursor = asString(obj?.next_cursor);
  return cursor && cursor.trim() ? cursor : "";
}

function formatOctalMode(mode: number | undefined): string {
  if (mode === undefined || !Number.isFinite(mode)) return "Not reported";
  return `0${mode.toString(8)}`;
}

const DeliveryStateCard: React.FC<{
  variant: "empty" | "denied" | "not-found" | "error" | "prompt";
  title: string;
  message: string;
  detail?: string;
  testId?: string;
}> = ({ variant, title, message, detail, testId }) => {
  const defaultTestId =
    variant === "denied"
      ? "delivery-denied-state"
      : variant === "empty"
        ? "delivery-empty-state"
        : variant === "not-found"
          ? "delivery-not-found-state"
          : variant === "prompt"
            ? "delivery-prompt-state"
            : "delivery-error-state";
  const role = variant === "denied" || variant === "error" ? "alert" : "status";
  const icon =
    variant === "denied" ? (
      <ShieldAlert size={18} style={{ flexShrink: 0, marginTop: 2 }} />
    ) : variant === "not-found" ? (
      <SearchX size={18} style={{ flexShrink: 0, marginTop: 2 }} />
    ) : variant === "error" ? (
      <AlertTriangle size={18} style={{ flexShrink: 0, marginTop: 2 }} />
    ) : variant === "empty" ? (
      <PackageOpen size={18} style={{ flexShrink: 0, marginTop: 2 }} />
    ) : (
      <Search size={18} style={{ flexShrink: 0, marginTop: 2 }} />
    );

  return (
    <div
      className={`delivery-state delivery-state-${variant}`}
      data-testid={testId ?? defaultTestId}
      data-state-variant={variant}
      role={role}
    >
      {icon}
      <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
        <strong>{title}</strong>
        <span>{message}</span>
        {detail && <span className="small muted">{detail}</span>}
      </div>
    </div>
  );
};

const PaginationBar: React.FC<{
  testIdPrefix: string;
  pageIndex: number;
  itemCount: number;
  nextCursor: string;
  loading: boolean;
  onPrev: () => void;
  onNext: () => void;
}> = ({ testIdPrefix, pageIndex, itemCount, nextCursor, loading, onPrev, onNext }) => (
  <div className="row-between wrap delivery-pagination" data-testid={`${testIdPrefix}-pagination`}>
    <span className="small muted" data-testid={`${testIdPrefix}-page-info`}>
      Page {pageIndex + 1} · {itemCount} {itemCount === 1 ? "record" : "records"}
      {nextCursor ? " · More pages available" : " · End of list"}
    </span>
    <div className="row">
      <button
        type="button"
        className="btn btn-sm"
        data-testid={`${testIdPrefix}-prev`}
        disabled={pageIndex === 0 || loading}
        onClick={onPrev}
      >
        <ChevronLeft size={13} /> Previous
      </button>
      <button
        type="button"
        className="btn btn-sm"
        data-testid={`${testIdPrefix}-next`}
        disabled={!nextCursor || loading}
        onClick={onNext}
      >
        Next <ChevronRight size={13} />
      </button>
    </div>
  </div>
);

export const DeliveryWorkspace: React.FC = () => {
  const { projects, getResource, loadResource, resolveEntityLabel, openEntityReference } = useApp();

  const [tab, setTab] = useState<DeliveryTab>("repositories");

  // Repositories tab state
  const [repoProject, setRepoProject] = useState<string>("");
  const [repoLimit, setRepoLimit] = useState<number>(50);
  const [repoCursors, setRepoCursors] = useState<Array<string | undefined>>([undefined]);
  const [repoPageIndex, setRepoPageIndex] = useState<number>(0);
  const [selectedRepoId, setSelectedRepoId] = useState<string>("");
  const [repoLookupInput, setRepoLookupInput] = useState<string>("");

  // Products tab state
  const [productProject, setProductProject] = useState<string>("");
  const [productLimit, setProductLimit] = useState<number>(50);
  const [productCursors, setProductCursors] = useState<Array<string | undefined>>([undefined]);
  const [productPageIndex, setProductPageIndex] = useState<number>(0);
  const [selectedProductId, setSelectedProductId] = useState<string>("");
  const [productLookupInput, setProductLookupInput] = useState<string>("");

  // Builds tab state (singular `build` query by ID only)
  const [buildInput, setBuildInput] = useState<string>("");
  const [activeBuildId, setActiveBuildId] = useState<string>("");
  const [knownBuildIds, setKnownBuildIds] = useState<string[]>([]);

  // Releases tab state
  const [releaseProductId, setReleaseProductId] = useState<string>("");
  const [releaseProductManual, setReleaseProductManual] = useState<string>("");
  const [releaseProductTouched, setReleaseProductTouched] = useState<boolean>(false);
  const [releaseLimit, setReleaseLimit] = useState<number>(50);
  const [releaseCursors, setReleaseCursors] = useState<Array<string | undefined>>([undefined]);
  const [releasePageIndex, setReleasePageIndex] = useState<number>(0);
  const [selectedReleaseId, setSelectedReleaseId] = useState<string>("");
  const [releaseLookupInput, setReleaseLookupInput] = useState<string>("");

  const repoCursor = repoCursors[repoPageIndex];
  const productCursor = productCursors[productPageIndex];
  const releaseCursor = releaseCursors[releasePageIndex];

  const repoListQuery = useMemo<ReadQuery>(
    () => ({
      kind: "repositories",
      project: repoProject || undefined,
      limit: repoLimit,
      cursor: repoCursor,
    }),
    [repoProject, repoLimit, repoCursor],
  );

  const repoDetailQuery = useMemo<ReadQuery | null>(
    () => (selectedRepoId ? { kind: "repository", id: selectedRepoId } : null),
    [selectedRepoId],
  );

  const productListQuery = useMemo<ReadQuery>(
    () => ({
      kind: "products",
      project: productProject || undefined,
      limit: productLimit,
      cursor: productCursor,
    }),
    [productProject, productLimit, productCursor],
  );

  const productDetailQuery = useMemo<ReadQuery | null>(
    () => (selectedProductId ? { kind: "product", id: selectedProductId } : null),
    [selectedProductId],
  );

  const releaseProductCatalogQuery = useMemo<ReadQuery>(
    () => ({ kind: "products", limit: 200 }),
    [],
  );

  const buildDetailQuery = useMemo<ReadQuery | null>(
    () => (activeBuildId ? { kind: "build", id: activeBuildId } : null),
    [activeBuildId],
  );

  const releaseListQuery = useMemo<ReadQuery | null>(
    () =>
      releaseProductId
        ? {
            kind: "releases",
            product: releaseProductId,
            limit: releaseLimit,
            cursor: releaseCursor,
          }
        : null,
    [releaseProductId, releaseLimit, releaseCursor],
  );

  const releaseDetailQuery = useMemo<ReadQuery | null>(
    () => (selectedReleaseId ? { kind: "release", id: selectedReleaseId } : null),
    [selectedReleaseId],
  );

  // Load active list queries when tab/filter/page changes
  useEffect(() => {
    if (tab === "repositories") {
      void loadResource(repoListQuery);
    }
  }, [tab, repoListQuery, loadResource]);

  useEffect(() => {
    if (tab === "repositories" && repoDetailQuery) {
      void loadResource(repoDetailQuery);
    }
  }, [tab, repoDetailQuery, loadResource]);

  useEffect(() => {
    if (tab === "products") {
      void loadResource(productListQuery);
    }
  }, [tab, productListQuery, loadResource]);

  useEffect(() => {
    if (tab === "products" && productDetailQuery) {
      void loadResource(productDetailQuery);
    }
  }, [tab, productDetailQuery, loadResource]);

  useEffect(() => {
    if (tab === "builds" && buildDetailQuery) {
      void loadResource(buildDetailQuery);
    }
  }, [tab, buildDetailQuery, loadResource]);

  useEffect(() => {
    if (tab === "releases") {
      void loadResource(releaseProductCatalogQuery);
    }
  }, [tab, releaseProductCatalogQuery, loadResource]);

  useEffect(() => {
    if (tab === "releases" && releaseListQuery) {
      void loadResource(releaseListQuery);
    }
  }, [tab, releaseListQuery, loadResource]);

  useEffect(() => {
    if (tab === "releases" && releaseDetailQuery) {
      void loadResource(releaseDetailQuery);
    }
  }, [tab, releaseDetailQuery, loadResource]);

  const repoListState = getResource(repoListQuery);
  const repoItems = useMemo(() => extractItems(repoListState.value), [repoListState.value]);
  const repoNextCursor = extractNextCursor(repoListState.value);
  const repoDetailState = repoDetailQuery
    ? getResource(repoDetailQuery)
    : { loading: false, warnings: [] };

  const productListState = getResource(productListQuery);
  const productItems = useMemo(
    () => extractItems(productListState.value),
    [productListState.value],
  );
  const productNextCursor = extractNextCursor(productListState.value);
  const productDetailState = productDetailQuery
    ? getResource(productDetailQuery)
    : { loading: false, warnings: [] };

  const catalogProductsState = getResource(releaseProductCatalogQuery);
  const catalogProducts = useMemo(() => {
    const fromCatalog = extractItems(catalogProductsState.value);
    return fromCatalog.length > 0 ? fromCatalog : productItems;
  }, [catalogProductsState.value, productItems]);

  // Auto-select first product for Releases if none chosen yet
  useEffect(() => {
    if (tab === "releases" && !releaseProductTouched && !releaseProductId && catalogProducts.length > 0) {
      const firstId = asString(catalogProducts[0].id);
      if (firstId) {
        setReleaseProductId(firstId);
      }
    }
  }, [tab, releaseProductTouched, releaseProductId, catalogProducts]);

  const buildState = buildDetailQuery
    ? getResource(buildDetailQuery)
    : { loading: false, warnings: [] };

  const releaseListState = releaseListQuery
    ? getResource(releaseListQuery)
    : { loading: false, warnings: [] };
  const releaseItems = useMemo(
    () => extractItems(releaseListState.value),
    [releaseListState.value],
  );
  const releaseNextCursor = extractNextCursor(releaseListState.value);
  const releaseDetailState = releaseDetailQuery
    ? getResource(releaseDetailQuery)
    : { loading: false, warnings: [] };

  // Track build IDs discovered on loaded releases for easy one-click singular build inspection
  useEffect(() => {
    const discovered: string[] = [];
    for (const rel of releaseItems) {
      for (const bid of asArray(rel.build_ids) ?? []) {
        const s = asString(bid);
        if (s && !discovered.includes(s)) discovered.push(s);
      }
    }
    const detailObj = asObject(releaseDetailState.value);
    for (const bid of asArray(detailObj?.build_ids) ?? []) {
      const s = asString(bid);
      if (s && !discovered.includes(s)) discovered.push(s);
    }
    if (discovered.length > 0) {
      setKnownBuildIds((prev) => {
        const merged = [...prev];
        let changed = false;
        for (const id of discovered) {
          if (!merged.includes(id)) {
            merged.push(id);
            changed = true;
          }
        }
        return changed ? merged.slice(0, 12) : prev;
      });
    }
  }, [releaseItems, releaseDetailState.value]);

  const handleRefresh = useCallback(() => {
    if (tab === "repositories") {
      void loadResource(repoListQuery);
      if (repoDetailQuery) void loadResource(repoDetailQuery);
    } else if (tab === "products") {
      void loadResource(productListQuery);
      if (productDetailQuery) void loadResource(productDetailQuery);
    } else if (tab === "builds") {
      if (buildDetailQuery) void loadResource(buildDetailQuery);
    } else if (tab === "releases") {
      void loadResource(releaseProductCatalogQuery);
      if (releaseListQuery) void loadResource(releaseListQuery);
      if (releaseDetailQuery) void loadResource(releaseDetailQuery);
    }
  }, [
    tab,
    loadResource,
    repoListQuery,
    repoDetailQuery,
    productListQuery,
    productDetailQuery,
    buildDetailQuery,
    releaseProductCatalogQuery,
    releaseListQuery,
    releaseDetailQuery,
  ]);

  const jumpToRepository = (repoId: string) => {
    setTab("repositories");
    setSelectedRepoId(repoId);
    setRepoLookupInput(repoId);
    void loadResource({ kind: "repository", id: repoId });
  };

  const jumpToProduct = (productId: string) => {
    setTab("products");
    setSelectedProductId(productId);
    setProductLookupInput(productId);
    void loadResource({ kind: "product", id: productId });
  };

  const jumpToBuild = (buildId: string) => {
    const trimmed = buildId.trim();
    if (!trimmed) return;
    setTab("builds");
    setBuildInput(trimmed);
    setActiveBuildId(trimmed);
    void loadResource({ kind: "build", id: trimmed });
  };

  const jumpToProductReleases = (productId: string) => {
    setTab("releases");
    setReleaseProductTouched(true);
    setReleaseProductId(productId);
    setReleaseProductManual("");
    setReleaseCursors([undefined]);
    setReleasePageIndex(0);
    setSelectedReleaseId("");
  };

  const renderFailureOrLoading = (
    state: ResourceState,
    subject: string,
    recordId?: string,
  ): React.ReactNode | null => {
    const kind = classifyDeliveryFailure(state);
    if (kind === "denied") {
      return (
        <DeliveryStateCard
          variant="denied"
          title={recordId ? `Access denied for ${recordId}` : "Access denied"}
          message={state.failure ?? "Permission denied."}
          detail="This record is restricted to current owning-project authority or assigned contributors. Denied access is shown separately from empty results."
        />
      );
    }
    if (kind === "not-found") {
      return (
        <DeliveryStateCard
          variant="not-found"
          title={recordId ? `${subject} not found (${recordId})` : `${subject} not found`}
          message={state.failure ?? `No ${subject.toLowerCase()} matched that ID.`}
        />
      );
    }
    if (kind === "invalid" || kind === "error") {
      return (
        <DeliveryStateCard
          variant="error"
          title={`Could not load ${subject.toLowerCase()}`}
          message={state.failure ?? "Unexpected error."}
          detail={state.failureCode ? `Error code: ${state.failureCode}` : undefined}
        />
      );
    }
    if (state.loading && state.value === undefined) {
      return <div className="small muted" style={{ padding: 12 }}>Loading {subject.toLowerCase()}...</div>;
    }
    return null;
  };

  const renderRepositoryDetail = () => {
    if (!selectedRepoId) {
      return (
        <DeliveryStateCard
          variant="prompt"
          title="Select a repository"
          message="Choose a repository from the list or enter a repository ID above to inspect its refs and metadata."
        />
      );
    }
    const statusNode = renderFailureOrLoading(repoDetailState, "Repository", selectedRepoId);
    if (statusNode) return statusNode;

    const repo = asObject(repoDetailState.value);
    if (!repo) {
      return (
        <DeliveryStateCard
          variant="prompt"
          title="Repository details unavailable"
          message="Click Refresh or choose a repository from the list."
        />
      );
    }

    const id = asString(repo.id) ?? selectedRepoId;
    const projectId = asString(repo.project_id) ?? "";
    const isPublic = asBool(repo.public) === true;
    const refs = (asArray(repo.refs) ?? [])
      .map((r) => asObject(r))
      .filter((r): r is JSONObject => r !== null);

    return (
      <div className="card delivery-detail-card" data-testid="delivery-repo-detail">
        <div className="row-between wrap">
          <div className="row wrap">
            <GitBranch size={16} />
            <strong style={{ fontSize: 16 }}>{asString(repo.name) ?? id}</strong>
            <span className={`badge ${isPublic ? "badge-green" : "badge-neutral"}`}>
              {isPublic ? "Public" : "Private"}
            </span>
            <span className="badge badge-neutral">Rev {asNumber(repo.revision) ?? 0}</span>
          </div>
          <EntityTimestamp seconds={asNumber(repo.created_at)} label="Created" />
        </div>

        {asString(repo.description) && (
          <p className="muted" style={{ margin: 0 }}>{asString(repo.description)}</p>
        )}

        <div className="delivery-meta-grid">
          <div>
            <div className="field-label">Repository ID</div>
            <div className="mono small">{id}</div>
          </div>
          <div>
            <div className="field-label">Project</div>
            <div className="small">
              {projectId ? `${resolveEntityLabel(projectId)} (${projectId})` : "Not reported"}
            </div>
          </div>
          <div>
            <div className="field-label">Default branch</div>
            <div className="mono small">{asString(repo.default_branch) ?? "Not reported"}</div>
          </div>
          <div>
            <div className="field-label">Created by</div>
            <div className="small">
              {asString(repo.created_by) ? resolveEntityLabel(asString(repo.created_by)!) : "Not reported"}
            </div>
          </div>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div className="field-label">Hosted refs ({refs.length})</div>
          {refs.length === 0 ? (
            <div className="small muted">No refs pushed to this repository yet.</div>
          ) : (
            <div className="delivery-table-wrap">
              <table className="delivery-table">
                <thead>
                  <tr>
                    <th>Ref</th>
                    <th>Commit</th>
                    <th>Artifact ID</th>
                  </tr>
                </thead>
                <tbody>
                  {refs.map((ref, idx) => (
                    <tr key={`${asString(ref.name) ?? idx}`}>
                      <td className="mono small">{asString(ref.name) ?? "—"}</td>
                      <td className="mono small">{asString(ref.commit) ?? "—"}</td>
                      <td className="mono small">{asString(ref.artifact_id) ?? "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <JSONInspector value={repo} title="Raw repository record" />
      </div>
    );
  };

  const renderProductDetail = () => {
    if (!selectedProductId) {
      return (
        <DeliveryStateCard
          variant="prompt"
          title="Select a software product"
          message="Choose a product from the list or enter a product ID above to inspect its recipe paths, capabilities, and releases."
        />
      );
    }
    const statusNode = renderFailureOrLoading(productDetailState, "Product", selectedProductId);
    if (statusNode) return statusNode;

    const product = asObject(productDetailState.value);
    if (!product) {
      return (
        <DeliveryStateCard
          variant="prompt"
          title="Product details unavailable"
          message="Click Refresh or choose a software product from the list."
        />
      );
    }

    const id = asString(product.id) ?? selectedProductId;
    const projectId = asString(product.project_id) ?? "";
    const repositoryId = asString(product.repository_id) ?? "";
    const capabilities = (asArray(product.capabilities) ?? [])
      .map((c) => asString(c) ?? "")
      .filter(Boolean);
    const recipePathsObj = asObject(product.recipe_paths);
    const recipePathEntries = recipePathsObj
      ? Object.entries(recipePathsObj).map(([plat, p]) => [plat, asString(p) ?? ""] as const)
      : [];

    return (
      <div className="card delivery-detail-card" data-testid="delivery-product-detail">
        <div className="row-between wrap">
          <div className="row wrap">
            <Package size={16} />
            <strong style={{ fontSize: 16 }}>{asString(product.name) ?? id}</strong>
            {asString(product.kind) && <StateBadge text={asString(product.kind)!} />}
            {asString(product.provenance) && (
              <span className="badge badge-neutral">{asString(product.provenance)}</span>
            )}
            <span className="badge badge-neutral">Rev {asNumber(product.revision) ?? 0}</span>
          </div>
          <div className="row wrap">
            <button
              type="button"
              className="btn btn-sm"
              data-testid="delivery-product-view-releases"
              onClick={() => jumpToProductReleases(id)}
            >
              <Tag size={13} /> View releases
            </button>
            {repositoryId && (
              <button
                type="button"
                className="btn btn-sm"
                data-testid="delivery-product-inspect-repo"
                onClick={() => jumpToRepository(repositoryId)}
              >
                <GitBranch size={13} /> Inspect repository
              </button>
            )}
          </div>
        </div>

        <div className="delivery-meta-grid">
          <div>
            <div className="field-label">Product ID</div>
            <div className="mono small">{id}</div>
          </div>
          <div>
            <div className="field-label">Project</div>
            <div className="small">
              {projectId ? `${resolveEntityLabel(projectId)} (${projectId})` : "Not reported"}
            </div>
          </div>
          <div>
            <div className="field-label">Repository ID</div>
            <div className="mono small">{repositoryId || "None"}</div>
          </div>
          <div>
            <div className="field-label">License</div>
            <div className="small">{asString(product.license) || "Not reported"}</div>
          </div>
          <div>
            <div className="field-label">Created by</div>
            <div className="small">
              {asString(product.created_by)
                ? resolveEntityLabel(asString(product.created_by)!)
                : "Not reported"}
            </div>
          </div>
          <div>
            <div className="field-label">Created</div>
            <EntityTimestamp seconds={asNumber(product.created_at)} />
          </div>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div className="field-label">Capabilities</div>
          {capabilities.length === 0 ? (
            <span className="small muted">None declared.</span>
          ) : (
            <div className="row wrap">
              {capabilities.map((cap) => (
                <span key={cap} className="badge badge-accent">
                  {cap}
                </span>
              ))}
            </div>
          )}
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div className="field-label">Build recipes</div>
          {asString(product.recipe_path) && (
            <div className="small">
              Default recipe: <span className="inline-code">{asString(product.recipe_path)}</span>
            </div>
          )}
          {recipePathEntries.length > 0 && (
            <div className="delivery-table-wrap">
              <table className="delivery-table">
                <thead>
                  <tr>
                    <th>Platform</th>
                    <th>Recipe path</th>
                  </tr>
                </thead>
                <tbody>
                  {recipePathEntries.map(([plat, rpath]) => (
                    <tr key={plat}>
                      <td className="mono small">{plat}</td>
                      <td className="mono small">{rpath}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {!asString(product.recipe_path) && recipePathEntries.length === 0 && (
            <span className="small muted">No recipe path declared.</span>
          )}
        </div>

        <JSONInspector value={product} title="Raw product record" />
      </div>
    );
  };

  const renderBuildDetail = () => {
    if (!activeBuildId) {
      return (
        <DeliveryStateCard
          variant="prompt"
          testId="delivery-build-prompt"
          title="Look up a software build by ID"
          message="Foundation observe exposes software builds individually via the singular build query. Enter a known build ID above or click a build ID on a release."
        />
      );
    }

    const statusNode = renderFailureOrLoading(buildState, "Build", activeBuildId);
    if (statusNode) return statusNode;

    const build = asObject(buildState.value);
    if (!build) {
      return (
        <DeliveryStateCard
          variant="prompt"
          title="Build details unavailable"
          message="Submit a build ID above to query observe."
        />
      );
    }

    const id = asString(build.id) ?? activeBuildId;
    const productId = asString(build.product_id) ?? "";
    const taskId = asString(build.task_id) ?? "";
    const builderId = asString(build.builder_id) ?? "";
    const runId = asString(build.run_id) ?? "";
    const artifactId = asString(build.artifact_id) ?? "";
    const source = asObject(build.source);
    const recipe = asObject(build.recipe);
    const steps = (asArray(recipe?.steps) ?? [])
      .map((s) => asObject(s))
      .filter((s): s is JSONObject => s !== null);
    const outputs = (asArray(recipe?.outputs) ?? [])
      .map((o) => asObject(o))
      .filter((o): o is JSONObject => o !== null);
    const dependencies = (asArray(recipe?.dependencies) ?? [])
      .map((d) => asObject(d))
      .filter((d): d is JSONObject => d !== null);
    const payloads = (asArray(build.payloads) ?? [])
      .map((p) => asObject(p))
      .filter((p): p is JSONObject => p !== null);

    return (
      <div className="card delivery-detail-card" data-testid="delivery-build-detail">
        <div className="row-between wrap">
          <div className="row wrap">
            <Hammer size={16} />
            <strong className="mono" style={{ fontSize: 15 }}>{id}</strong>
            <StateBadge text={asString(build.state) ?? "unknown"} />
            {asNumber(build.spec_generation) !== undefined && (
              <span className="badge badge-neutral">Spec gen {asNumber(build.spec_generation)}</span>
            )}
          </div>
          <EntityTimestamp seconds={asNumber(build.created_at)} label="Created" />
        </div>

        <div className="delivery-meta-grid">
          <div>
            <div className="field-label">Product</div>
            {productId ? (
              <button
                type="button"
                className="entity-link mono small"
                onClick={() => jumpToProduct(productId)}
              >
                {productId}
              </button>
            ) : (
              <span className="small muted">Not reported</span>
            )}
          </div>
          <div>
            <div className="field-label">Task</div>
            {taskId ? (
              <button
                type="button"
                className="entity-link mono small"
                onClick={() => openEntityReference({ kind: "task", id: taskId })}
              >
                {resolveEntityLabel(taskId)}
              </button>
            ) : (
              <span className="small muted">Not reported</span>
            )}
          </div>
          <div>
            <div className="field-label">Created by</div>
            <div className="small">
              {asString(build.created_by)
                ? resolveEntityLabel(asString(build.created_by)!)
                : "Not reported"}
            </div>
          </div>
          <div>
            <div className="field-label">Builder</div>
            <div className="small">
              {builderId ? resolveEntityLabel(builderId) : "Not submitted yet"}
            </div>
          </div>
          <div>
            <div className="field-label">Run ID</div>
            {runId ? (
              <button
                type="button"
                className="entity-link mono small"
                onClick={() => openEntityReference({ kind: "run", id: runId })}
              >
                {runId}
              </button>
            ) : (
              <span className="small muted">None</span>
            )}
          </div>
          <div>
            <div className="field-label">Artifact ID</div>
            <div className="mono small">{artifactId || "None"}</div>
          </div>
        </div>

        {source && (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <div className="field-label">Pinned source</div>
            <div className="delivery-meta-grid">
              <div>
                <div className="small muted">Repository</div>
                {asString(source.repository_id) ? (
                  <button
                    type="button"
                    className="entity-link mono small"
                    onClick={() => jumpToRepository(asString(source.repository_id)!)}
                  >
                    {asString(source.repository_id)}
                  </button>
                ) : (
                  <span className="small muted">Not reported</span>
                )}
              </div>
              <div>
                <div className="small muted">Commit</div>
                <div className="mono small">{asString(source.commit) ?? "Not reported"}</div>
              </div>
              {asString(source.ref) && (
                <div>
                  <div className="small muted">Ref</div>
                  <div className="mono small">{asString(source.ref)}</div>
                </div>
              )}
            </div>
          </div>
        )}

        {recipe && (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div className="field-label">Recipe</div>
            <div className="delivery-meta-grid">
              <div>
                <div className="small muted">Version</div>
                <div className="mono small">{asString(recipe.version) ?? "Not reported"}</div>
              </div>
              <div>
                <div className="small muted">Platform</div>
                <div className="mono small">{asString(recipe.platform) ?? "Not reported"}</div>
              </div>
              <div>
                <div className="small muted">Profile</div>
                <div className="small">{asString(recipe.profile) || "default"}</div>
              </div>
              <div>
                <div className="small muted">Timeout</div>
                <div className="small">
                  {asNumber(recipe.timeout_seconds) !== undefined
                    ? `${asNumber(recipe.timeout_seconds)}s`
                    : "Not reported"}
                </div>
              </div>
              <div>
                <div className="small muted">Recipe SHA-256</div>
                <div className="mono small" style={{ wordBreak: "break-all" }}>
                  {asString(build.recipe_sha256) ?? "Not reported"}
                </div>
              </div>
            </div>

            {steps.length > 0 && (
              <div>
                <div className="small muted" style={{ marginBottom: 4 }}>
                  Steps ({steps.length})
                </div>
                <div className="code-block">
                  {steps
                    .map((s) => (asArray(s.args) ?? []).map((a) => asString(a) ?? "").join(" "))
                    .join("\n")}
                </div>
              </div>
            )}

            {outputs.length > 0 && (
              <div className="row wrap">
                <span className="small muted">Declared outputs:</span>
                {outputs.map((o, idx) => (
                  <span key={`${asString(o.path) ?? idx}`} className="inline-code">
                    {asString(o.path) ?? "—"} ({formatOctalMode(asNumber(o.mode))})
                  </span>
                ))}
              </div>
            )}

            {dependencies.length > 0 && (
              <div className="small muted">
                Dependencies: {dependencies.length} pinned release(s)
              </div>
            )}
          </div>
        )}

        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div className="field-label">Submitted payloads ({payloads.length})</div>
          {payloads.length === 0 ? (
            <span className="small muted">No submitted payloads recorded on this build.</span>
          ) : (
            <div className="delivery-table-wrap">
              <table className="delivery-table">
                <thead>
                  <tr>
                    <th>Path</th>
                    <th>Size</th>
                    <th>Mode</th>
                    <th>SHA-256</th>
                  </tr>
                </thead>
                <tbody>
                  {payloads.map((p, idx) => (
                    <tr key={`${asString(p.path) ?? idx}`}>
                      <td className="mono small">{asString(p.path) ?? "—"}</td>
                      <td className="small">{formatBytes(asNumber(p.size))}</td>
                      <td className="mono small">{formatOctalMode(asNumber(p.mode))}</td>
                      <td className="mono small">{asString(p.sha256) ?? "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <JSONInspector value={build} title="Raw build record" />
      </div>
    );
  };

  const renderReleaseDetail = () => {
    if (!selectedReleaseId) {
      return (
        <DeliveryStateCard
          variant="prompt"
          title="Select a release"
          message="Choose a release from the list or enter a release ID above to inspect its signed manifest, platforms, and linked builds."
        />
      );
    }
    const statusNode = renderFailureOrLoading(releaseDetailState, "Release", selectedReleaseId);
    if (statusNode) return statusNode;

    const release = asObject(releaseDetailState.value);
    if (!release) {
      return (
        <DeliveryStateCard
          variant="prompt"
          title="Release details unavailable"
          message="Click Refresh or choose a release from the list."
        />
      );
    }

    const id = asString(release.id) ?? selectedReleaseId;
    const manifest = asObject(release.manifest);
    const revoked = asBool(release.revoked) === true;
    const buildIds = (asArray(release.build_ids) ?? [])
      .map((b) => asString(b) ?? "")
      .filter(Boolean);
    const source = asObject(manifest?.source);
    const platforms = (asArray(manifest?.platforms) ?? [])
      .map((p) => asObject(p))
      .filter((p): p is JSONObject => p !== null);
    const productId = asString(manifest?.product_id) ?? "";
    const projectId = asString(manifest?.project_id) ?? "";

    return (
      <div className="card delivery-detail-card" data-testid="delivery-release-detail">
        <div className="row-between wrap">
          <div className="row wrap">
            <Tag size={16} />
            <strong style={{ fontSize: 16 }}>
              {asString(manifest?.version) ? `v${asString(manifest?.version)}` : id}
            </strong>
            <StateBadge text={revoked ? "revoked" : "active"} />
            {asNumber(manifest?.revision) !== undefined && (
              <span className="badge badge-neutral">Rev {asNumber(manifest?.revision)}</span>
            )}
            {asString(manifest?.kind) && (
              <span className="badge badge-neutral">{asString(manifest?.kind)}</span>
            )}
          </div>
          <EntityTimestamp seconds={asNumber(manifest?.created_at)} label="Created" />
        </div>

        <div className="delivery-meta-grid">
          <div>
            <div className="field-label">Release ID</div>
            <div className="mono small">{id}</div>
          </div>
          <div>
            <div className="field-label">Product</div>
            {productId ? (
              <button
                type="button"
                className="entity-link mono small"
                onClick={() => jumpToProduct(productId)}
              >
                {productId}
              </button>
            ) : (
              <span className="small muted">Not reported</span>
            )}
          </div>
          <div>
            <div className="field-label">Project</div>
            <div className="small">
              {projectId ? `${resolveEntityLabel(projectId)} (${projectId})` : "Not reported"}
            </div>
          </div>
          <div>
            <div className="field-label">Created by</div>
            <div className="small">
              {asString(release.created_by)
                ? resolveEntityLabel(asString(release.created_by)!)
                : "Not reported"}
            </div>
          </div>
          <div>
            <div className="field-label">Signing key ID</div>
            <div className="mono small">{asString(release.key_id) ?? "Not reported"}</div>
          </div>
          <div>
            <div className="field-label">Instance ID</div>
            <div className="mono small">{asString(manifest?.instance_id) ?? "Not reported"}</div>
          </div>
        </div>

        {source && (
          <div className="delivery-meta-grid">
            <div>
              <div className="field-label">Source repository</div>
              {asString(source.repository_id) ? (
                <button
                  type="button"
                  className="entity-link mono small"
                  onClick={() => jumpToRepository(asString(source.repository_id)!)}
                >
                  {asString(source.repository_id)}
                </button>
              ) : (
                <span className="small muted">Not reported</span>
              )}
            </div>
            <div>
              <div className="field-label">Source commit</div>
              <div className="mono small">{asString(source.commit) ?? "Not reported"}</div>
            </div>
          </div>
        )}

        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div className="field-label">Linked builds ({buildIds.length})</div>
          {buildIds.length === 0 ? (
            <span className="small muted">No build IDs recorded.</span>
          ) : (
            <div className="row wrap">
              {buildIds.map((bid) => (
                <button
                  key={bid}
                  type="button"
                  className="btn btn-sm"
                  data-testid={`delivery-release-build-${bid}`}
                  onClick={() => jumpToBuild(bid)}
                >
                  <Hammer size={12} /> <span className="mono">{bid}</span>
                  <ArrowRight size={12} />
                </button>
              ))}
            </div>
          )}
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div className="field-label">Platforms ({platforms.length})</div>
          {platforms.length === 0 ? (
            <span className="small muted">No platform artifacts in manifest.</span>
          ) : (
            <div className="delivery-table-wrap">
              <table className="delivery-table">
                <thead>
                  <tr>
                    <th>Platform</th>
                    <th>Profile</th>
                    <th>Size</th>
                    <th>Artifact ID</th>
                    <th>SHA-256</th>
                  </tr>
                </thead>
                <tbody>
                  {platforms.map((plat, idx) => (
                    <tr key={`${asString(plat.platform) ?? idx}`}>
                      <td className="mono small">{asString(plat.platform) ?? "—"}</td>
                      <td className="small">{asString(plat.profile) || "default"}</td>
                      <td className="small">{formatBytes(asNumber(plat.size))}</td>
                      <td className="mono small">{asString(plat.artifact_id) ?? "—"}</td>
                      <td className="mono small">{asString(plat.sha256) ?? "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <JSONInspector value={release} title="Raw release record" />
      </div>
    );
  };

  const repoListFailure = classifyDeliveryFailure(repoListState);
  const productListFailure = classifyDeliveryFailure(productListState);
  const releaseListFailure = classifyDeliveryFailure(releaseListState);

  const releaseProductInCatalog = catalogProducts.some(
    (p) => asString(p.id) === releaseProductId,
  );

  return (
    <div className="scroll-page" data-testid="delivery-workspace">
      <div className="page-container">
        <div className="page-heading">
          <div>
            <div className="row wrap">
              <h1>Hosted delivery</h1>
              <span className="badge badge-neutral" data-testid="delivery-readonly-badge">
                <Eye size={12} /> Read-only
              </span>
            </div>
            <p className="page-subtitle">
              Inspect hosted repositories, software products, individual builds by ID, and product releases from observe. No writes are performed from this view.
            </p>
          </div>
          <button
            type="button"
            className="btn btn-sm"
            data-testid="delivery-refresh"
            onClick={handleRefresh}
          >
            <RefreshCw size={13} /> Refresh
          </button>
        </div>

        <div className="row-between wrap">
          <div className="segmented" role="tablist" aria-label="Hosted delivery records">
            {(
              [
                ["repositories", "Repositories", <GitBranch key="r" size={13} />],
                ["products", "Products", <Package key="p" size={13} />],
                ["builds", "Builds (by ID)", <Hammer key="b" size={13} />],
                ["releases", "Releases", <Tag key="rel" size={13} />],
              ] as const
            ).map(([id, label, icon]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={tab === id}
                data-testid={`delivery-tab-${id}`}
                className={tab === id ? "active" : ""}
                onClick={() => setTab(id)}
              >
                <span className="row" style={{ gap: 5 }}>
                  {icon}
                  {label}
                </span>
              </button>
            ))}
          </div>
        </div>

        {/* REPOSITORIES TAB */}
        {tab === "repositories" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            <div className="card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <div className="row wrap" style={{ justifyContent: "space-between" }}>
                <div className="row wrap">
                  <label className="row small">
                    <span className="muted">Project</span>
                    <select
                      className="select"
                      style={{ width: 210 }}
                      aria-label="Filter repositories by project"
                      data-testid="delivery-repo-project-filter"
                      value={repoProject}
                      onChange={(e) => {
                        setRepoProject(e.target.value);
                        setRepoCursors([undefined]);
                        setRepoPageIndex(0);
                        setSelectedRepoId("");
                      }}
                    >
                      <option value="">All projects</option>
                      {projects.map((p) => {
                        const pid = asString(p.id) ?? "";
                        return (
                          <option key={pid} value={pid}>
                            {asString(p.name) ?? pid}
                          </option>
                        );
                      })}
                    </select>
                  </label>
                  <label className="row small">
                    <span className="muted">Page size</span>
                    <select
                      className="select"
                      style={{ width: 92 }}
                      aria-label="Repository page size"
                      data-testid="delivery-repo-limit"
                      value={repoLimit}
                      onChange={(e) => {
                        setRepoLimit(Number(e.target.value));
                        setRepoCursors([undefined]);
                        setRepoPageIndex(0);
                      }}
                    >
                      {PAGE_SIZE_OPTIONS.map((n) => (
                        <option key={n} value={n}>
                          {n}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>

                <form
                  className="row"
                  data-testid="delivery-repo-lookup-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const trimmed = repoLookupInput.trim();
                    if (!trimmed) return;
                    setSelectedRepoId(trimmed);
                    void loadResource({ kind: "repository", id: trimmed });
                  }}
                >
                  <input
                    className="input"
                    style={{ width: 280 }}
                    placeholder="Inspect repository by ID (repository_...)"
                    aria-label="Inspect repository by ID"
                    data-testid="delivery-repo-id-input"
                    value={repoLookupInput}
                    onChange={(e) => setRepoLookupInput(e.target.value)}
                  />
                  <button
                    type="submit"
                    className="btn btn-sm"
                    data-testid="delivery-repo-lookup-submit"
                    disabled={!repoLookupInput.trim()}
                  >
                    <Search size={13} /> Inspect
                  </button>
                </form>
              </div>

              <PaginationBar
                testIdPrefix="delivery-repo"
                pageIndex={repoPageIndex}
                itemCount={repoItems.length}
                nextCursor={repoNextCursor}
                loading={repoListState.loading}
                onPrev={() => setRepoPageIndex((i) => Math.max(0, i - 1))}
                onNext={() => {
                  if (!repoNextCursor) return;
                  setRepoCursors((prev) => [...prev.slice(0, repoPageIndex + 1), repoNextCursor]);
                  setRepoPageIndex((i) => i + 1);
                }}
              />
            </div>

            <div className="delivery-split">
              <div className="card delivery-list-panel" data-testid="delivery-repo-list">
                {repoListFailure !== "none" ? (
                  renderFailureOrLoading(repoListState, "Repositories")
                ) : repoListState.loading && repoListState.value === undefined ? (
                  <div className="small muted">Loading repositories...</div>
                ) : repoItems.length === 0 ? (
                  <DeliveryStateCard
                    variant="empty"
                    title="No repositories found"
                    message={
                      repoNextCursor
                        ? "No visible repositories on this page, but additional pages exist."
                        : repoProject
                          ? "No visible hosted repositories belong to this project."
                          : "No visible hosted repositories were returned by observe."
                    }
                    detail="Private repositories require current owning-project authority or task assignment; inspect a specific repository ID above to verify denied access."
                  />
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    {repoItems.map((repo) => {
                      const id = asString(repo.id) ?? "";
                      const isPublic = asBool(repo.public) === true;
                      const refsCount = (asArray(repo.refs) ?? []).length;
                      return (
                        <button
                          key={id}
                          type="button"
                          data-testid={`delivery-repo-row-${id}`}
                          className={`list-row ${selectedRepoId === id ? "active" : ""}`}
                          onClick={() => {
                            setSelectedRepoId(id);
                            setRepoLookupInput(id);
                          }}
                        >
                          <div className="row-between">
                            <strong>{asString(repo.name) ?? id}</strong>
                            <span className={`badge ${isPublic ? "badge-green" : "badge-neutral"}`}>
                              {isPublic ? "Public" : <><Lock size={10} /> Private</>}
                            </span>
                          </div>
                          <div className="mono small muted">{id}</div>
                          <div className="small muted">
                            {resolveEntityLabel(asString(repo.project_id) ?? "")} ·{" "}
                            {asString(repo.default_branch) ?? "main"} · {refsCount}{" "}
                            {refsCount === 1 ? "ref" : "refs"} · Rev {asNumber(repo.revision) ?? 0}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="delivery-detail-panel">{renderRepositoryDetail()}</div>
            </div>
          </div>
        )}

        {/* PRODUCTS TAB */}
        {tab === "products" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            <div className="card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <div className="row wrap" style={{ justifyContent: "space-between" }}>
                <div className="row wrap">
                  <label className="row small">
                    <span className="muted">Project</span>
                    <select
                      className="select"
                      style={{ width: 210 }}
                      aria-label="Filter products by project"
                      data-testid="delivery-product-project-filter"
                      value={productProject}
                      onChange={(e) => {
                        setProductProject(e.target.value);
                        setProductCursors([undefined]);
                        setProductPageIndex(0);
                        setSelectedProductId("");
                      }}
                    >
                      <option value="">All projects</option>
                      {projects.map((p) => {
                        const pid = asString(p.id) ?? "";
                        return (
                          <option key={pid} value={pid}>
                            {asString(p.name) ?? pid}
                          </option>
                        );
                      })}
                    </select>
                  </label>
                  <label className="row small">
                    <span className="muted">Page size</span>
                    <select
                      className="select"
                      style={{ width: 92 }}
                      aria-label="Product page size"
                      data-testid="delivery-product-limit"
                      value={productLimit}
                      onChange={(e) => {
                        setProductLimit(Number(e.target.value));
                        setProductCursors([undefined]);
                        setProductPageIndex(0);
                      }}
                    >
                      {PAGE_SIZE_OPTIONS.map((n) => (
                        <option key={n} value={n}>
                          {n}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>

                <form
                  className="row"
                  data-testid="delivery-product-lookup-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const trimmed = productLookupInput.trim();
                    if (!trimmed) return;
                    setSelectedProductId(trimmed);
                    void loadResource({ kind: "product", id: trimmed });
                  }}
                >
                  <input
                    className="input"
                    style={{ width: 280 }}
                    placeholder="Inspect product by ID (product_...)"
                    aria-label="Inspect product by ID"
                    data-testid="delivery-product-id-input"
                    value={productLookupInput}
                    onChange={(e) => setProductLookupInput(e.target.value)}
                  />
                  <button
                    type="submit"
                    className="btn btn-sm"
                    data-testid="delivery-product-lookup-submit"
                    disabled={!productLookupInput.trim()}
                  >
                    <Search size={13} /> Inspect
                  </button>
                </form>
              </div>

              <PaginationBar
                testIdPrefix="delivery-product"
                pageIndex={productPageIndex}
                itemCount={productItems.length}
                nextCursor={productNextCursor}
                loading={productListState.loading}
                onPrev={() => setProductPageIndex((i) => Math.max(0, i - 1))}
                onNext={() => {
                  if (!productNextCursor) return;
                  setProductCursors((prev) => [
                    ...prev.slice(0, productPageIndex + 1),
                    productNextCursor,
                  ]);
                  setProductPageIndex((i) => i + 1);
                }}
              />
            </div>

            <div className="delivery-split">
              <div className="card delivery-list-panel" data-testid="delivery-product-list">
                {productListFailure !== "none" ? (
                  renderFailureOrLoading(productListState, "Software products")
                ) : productListState.loading && productListState.value === undefined ? (
                  <div className="small muted">Loading software products...</div>
                ) : productItems.length === 0 ? (
                  <DeliveryStateCard
                    variant="empty"
                    title="No software products found"
                    message={
                      productProject
                        ? "No registered software products belong to this project."
                        : "No software products are registered yet."
                    }
                  />
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    {productItems.map((prod) => {
                      const id = asString(prod.id) ?? "";
                      return (
                        <button
                          key={id}
                          type="button"
                          data-testid={`delivery-product-row-${id}`}
                          className={`list-row ${selectedProductId === id ? "active" : ""}`}
                          onClick={() => {
                            setSelectedProductId(id);
                            setProductLookupInput(id);
                          }}
                        >
                          <div className="row-between">
                            <strong>{asString(prod.name) ?? id}</strong>
                            <div className="row" style={{ gap: 4 }}>
                              {asString(prod.kind) && (
                                <span className="badge badge-neutral">{asString(prod.kind)}</span>
                              )}
                              {asString(prod.provenance) && (
                                <span className="badge badge-accent">
                                  {asString(prod.provenance)}
                                </span>
                              )}
                            </div>
                          </div>
                          <div className="mono small muted">{id}</div>
                          <div className="small muted">
                            {resolveEntityLabel(asString(prod.project_id) ?? "")} ·{" "}
                            {asString(prod.license) || "No license"} · Rev{" "}
                            {asNumber(prod.revision) ?? 0}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="delivery-detail-panel">{renderProductDetail()}</div>
            </div>
          </div>
        )}

        {/* BUILDS TAB (SINGULAR `build` LOOKUP BY ID ONLY) */}
        {tab === "builds" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            <div className="card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <form
                className="row wrap"
                data-testid="delivery-build-lookup-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  const trimmed = buildInput.trim();
                  if (!trimmed) return;
                  setActiveBuildId(trimmed);
                  void loadResource({ kind: "build", id: trimmed });
                }}
              >
                <input
                  className="input"
                  style={{ flex: 1, minWidth: 260 }}
                  placeholder="Enter build ID (build_...)"
                  aria-label="Build ID"
                  data-testid="delivery-build-id-input"
                  value={buildInput}
                  onChange={(e) => setBuildInput(e.target.value)}
                />
                <button
                  type="submit"
                  className="btn btn-primary btn-sm"
                  data-testid="delivery-build-lookup-submit"
                  disabled={!buildInput.trim()}
                >
                  <Search size={13} /> Inspect build
                </button>
                {activeBuildId && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    data-testid="delivery-build-clear"
                    onClick={() => {
                      setBuildInput("");
                      setActiveBuildId("");
                    }}
                  >
                    Clear
                  </button>
                )}
              </form>

              <div className="small muted">
                Uses observe&apos;s singular <span className="inline-code">build</span> query (Foundation does not expose a plural builds list query). Access requires current owning-project authority or active assignment.
              </div>

              {knownBuildIds.length > 0 && (
                <div className="row wrap">
                  <span className="small muted">From loaded releases:</span>
                  {knownBuildIds.map((bid) => (
                    <button
                      key={bid}
                      type="button"
                      className="btn btn-sm"
                      onClick={() => jumpToBuild(bid)}
                    >
                      <Hammer size={12} /> <span className="mono">{bid}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            {renderBuildDetail()}
          </div>
        )}

        {/* RELEASES TAB */}
        {tab === "releases" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            <div className="card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <div className="row wrap" style={{ justifyContent: "space-between" }}>
                <div className="row wrap">
                  <label className="row small">
                    <span className="muted">Product</span>
                    <select
                      className="select"
                      style={{ width: 230 }}
                      aria-label="Select product for releases"
                      data-testid="delivery-release-product-select"
                      value={releaseProductId}
                      onChange={(e) => {
                        setReleaseProductTouched(true);
                        setReleaseProductId(e.target.value);
                        setReleaseCursors([undefined]);
                        setReleasePageIndex(0);
                        setSelectedReleaseId("");
                      }}
                    >
                      <option value="">Choose a product...</option>
                      {releaseProductId && !releaseProductInCatalog && (
                        <option value={releaseProductId}>{releaseProductId}</option>
                      )}
                      {catalogProducts.map((p) => {
                        const pid = asString(p.id) ?? "";
                        return (
                          <option key={pid} value={pid}>
                            {asString(p.name) ?? pid} ({pid.slice(0, 14)}...)
                          </option>
                        );
                      })}
                    </select>
                  </label>

                  <form
                    className="row"
                    data-testid="delivery-release-product-form"
                    onSubmit={(e) => {
                      e.preventDefault();
                      const trimmed = releaseProductManual.trim();
                      if (!trimmed) return;
                      setReleaseProductTouched(true);
                      setReleaseProductId(trimmed);
                      setReleaseCursors([undefined]);
                      setReleasePageIndex(0);
                      setSelectedReleaseId("");
                    }}
                  >
                    <input
                      className="input"
                      style={{ width: 210 }}
                      placeholder="Or product ID (product_...)"
                      aria-label="Product ID for releases"
                      data-testid="delivery-release-product-input"
                      value={releaseProductManual}
                      onChange={(e) => setReleaseProductManual(e.target.value)}
                    />
                    <button
                      type="submit"
                      className="btn btn-sm"
                      data-testid="delivery-release-product-submit"
                      disabled={!releaseProductManual.trim()}
                    >
                      Load
                    </button>
                  </form>

                  <label className="row small">
                    <span className="muted">Page size</span>
                    <select
                      className="select"
                      style={{ width: 92 }}
                      aria-label="Release page size"
                      data-testid="delivery-release-limit"
                      value={releaseLimit}
                      onChange={(e) => {
                        setReleaseLimit(Number(e.target.value));
                        setReleaseCursors([undefined]);
                        setReleasePageIndex(0);
                      }}
                    >
                      {PAGE_SIZE_OPTIONS.map((n) => (
                        <option key={n} value={n}>
                          {n}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>

                <form
                  className="row"
                  data-testid="delivery-release-lookup-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const trimmed = releaseLookupInput.trim();
                    if (!trimmed) return;
                    setSelectedReleaseId(trimmed);
                    void loadResource({ kind: "release", id: trimmed });
                  }}
                >
                  <input
                    className="input"
                    style={{ width: 240 }}
                    placeholder="Inspect release by ID (release_...)"
                    aria-label="Inspect release by ID"
                    data-testid="delivery-release-id-input"
                    value={releaseLookupInput}
                    onChange={(e) => setReleaseLookupInput(e.target.value)}
                  />
                  <button
                    type="submit"
                    className="btn btn-sm"
                    data-testid="delivery-release-lookup-submit"
                    disabled={!releaseLookupInput.trim()}
                  >
                    <Search size={13} /> Inspect
                  </button>
                </form>
              </div>

              {releaseProductId && (
                <PaginationBar
                  testIdPrefix="delivery-release"
                  pageIndex={releasePageIndex}
                  itemCount={releaseItems.length}
                  nextCursor={releaseNextCursor}
                  loading={releaseListState.loading}
                  onPrev={() => setReleasePageIndex((i) => Math.max(0, i - 1))}
                  onNext={() => {
                    if (!releaseNextCursor) return;
                    setReleaseCursors((prev) => [
                      ...prev.slice(0, releasePageIndex + 1),
                      releaseNextCursor,
                    ]);
                    setReleasePageIndex((i) => i + 1);
                  }}
                />
              )}
            </div>

            <div className="delivery-split">
              <div className="card delivery-list-panel" data-testid="delivery-release-list">
                {!releaseProductId ? (
                  catalogProductsState.loading && catalogProducts.length === 0 ? (
                    <div className="small muted">Loading software products...</div>
                  ) : (
                    <DeliveryStateCard
                      variant="empty"
                      title="No product selected"
                      message="Select a software product or enter a product ID above to list its releases."
                      detail="Foundation release queries require a product ID."
                    />
                  )
                ) : releaseListFailure !== "none" ? (
                  renderFailureOrLoading(releaseListState, "Releases", releaseProductId)
                ) : releaseListState.loading && releaseListState.value === undefined ? (
                  <div className="small muted">Loading releases...</div>
                ) : releaseItems.length === 0 ? (
                  <DeliveryStateCard
                    variant="empty"
                    title="No releases found"
                    message="No published releases exist for this software product yet."
                  />
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    {releaseItems.map((rel) => {
                      const id = asString(rel.id) ?? "";
                      const manifest = asObject(rel.manifest);
                      const revoked = asBool(rel.revoked) === true;
                      const platformCount = (asArray(manifest?.platforms) ?? []).length;
                      const buildCount = (asArray(rel.build_ids) ?? []).length;
                      return (
                        <button
                          key={id}
                          type="button"
                          data-testid={`delivery-release-row-${id}`}
                          className={`list-row ${selectedReleaseId === id ? "active" : ""}`}
                          onClick={() => {
                            setSelectedReleaseId(id);
                            setReleaseLookupInput(id);
                          }}
                        >
                          <div className="row-between">
                            <strong>
                              {asString(manifest?.version) ? `v${asString(manifest?.version)}` : id}
                            </strong>
                            <StateBadge text={revoked ? "revoked" : "active"} />
                          </div>
                          <div className="mono small muted">{id}</div>
                          <div className="small muted">
                            Rev {asNumber(manifest?.revision) ?? 0} · {platformCount}{" "}
                            {platformCount === 1 ? "platform" : "platforms"} · {buildCount}{" "}
                            {buildCount === 1 ? "build" : "builds"}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="delivery-detail-panel">{renderReleaseDetail()}</div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
