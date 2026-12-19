import type { ConnectionSnapshot, EditorKind, JSONObject, JSONValue } from "./types.js";
import { asArray, asBool, asNumber, asObject, asString } from "./types.js";

/** Mirrors fdn domain.ProviderCatalogVersion. */
export const PROVIDER_CATALOG_VERSION = 1;

/** Mirrors fdn domain.ProviderCatalogFreshSeconds. */
export const PROVIDER_CATALOG_FRESH_SECONDS = 90;

export const MODEL_CHOICE_EDITOR_KINDS: ReadonlySet<EditorKind> = new Set<EditorKind>([
  "taskCreate",
  "taskProvider",
  "agentPreferences",
  "localPreferences",
]);

export interface ModelCatalogTarget {
  /** Enrolled agent ID queried via `agent model-options <agentId>`. */
  agentId: string;
  /** Exact expected computer binding ID (`binding_id`), e.g. `device_id || agent_id`. */
  bindingId: string;
  /** Expected identity generation when known (current connected computer). */
  generation?: number;
}

export interface MatchedModelCatalogComputer {
  bindingId: string;
  deviceName?: string;
  generation: number;
  receivedAt: number;
}

export type ModelCatalogStatus =
  | "eligible"
  | "no-target"
  | "missing-catalog"
  | "different-computer"
  | "stale"
  | "provider-missing"
  | "unauthenticated"
  | "provider-problem"
  | "model-problem"
  | "no-models";

export interface ModelCatalogFreshnessOptions {
  /** Local wall-clock timestamp (ms) when `catalogValue` was loaded or observed. */
  loadedAtMs?: number;
  /** Current local wall-clock timestamp (ms) at evaluation time (defaults to `Date.now()`). */
  nowMs?: number;
}

export interface ModelCatalogResolution {
  models: string[];
  matchedComputer?: MatchedModelCatalogComputer;
  status: ModelCatalogStatus;
  /** Local wall-clock timestamp (ms) after which an eligible catalog becomes stale (when `loadedAtMs` was supplied). */
  expiresAtMs?: number;
}

export function isModelChoiceEditorKind(kind: EditorKind): boolean {
  return MODEL_CHOICE_EDITOR_KINDS.has(kind);
}

/**
 * Resolves the intended agent and computer binding for an editor's model dropdown:
 * - `localPreferences`: always the locally connected computer (`snapshot.binding` / `snapshot.actor`).
 * - `agentPreferences`: `requestTarget` (or current actor); pins to local computer's `device_id` + `generation`
 *   when targeting the locally connected agent, or `agentId` for another enrolled agent.
 * - `taskCreate`: the currently selected `assigneeId` (returns null when unassigned).
 * - `taskProvider`: the task's `initialAssigneeId` (returns null when unassigned).
 */
export function resolveEditorModelCatalogTarget(params: {
  kind: EditorKind;
  requestTarget?: string;
  assigneeId?: string;
  initialAssigneeId?: string;
  snapshot: Pick<ConnectionSnapshot, "actor" | "binding">;
}): ModelCatalogTarget | null {
  const { kind, requestTarget, assigneeId, initialAssigneeId, snapshot } = params;
  if (!isModelChoiceEditorKind(kind)) return null;

  const localAgentId = snapshot.binding?.agent_id?.trim() || snapshot.actor?.id?.trim() || "";
  let agentId = "";

  if (kind === "localPreferences") {
    agentId = localAgentId;
  } else if (kind === "agentPreferences") {
    agentId = requestTarget?.trim() || localAgentId;
  } else if (kind === "taskCreate") {
    agentId = assigneeId?.trim() || "";
  } else if (kind === "taskProvider") {
    agentId = initialAssigneeId?.trim() || "";
  }

  if (!agentId) return null;

  if (snapshot.binding && snapshot.binding.agent_id === agentId) {
    const bindingId = snapshot.binding.device_id?.trim() || agentId;
    const generation =
      typeof snapshot.binding.generation === "number" &&
      Number.isInteger(snapshot.binding.generation) &&
      snapshot.binding.generation > 0
        ? snapshot.binding.generation
        : undefined;
    return { agentId, bindingId, generation };
  }

  // Non-Founder enrolled computers have no separate device_id; BindingID() equals agent_id.
  return { agentId, bindingId: agentId };
}

/**
 * Mirrors fdn domain.HealthAge(observedAt, eventAt, receivedAt, now):
 * anchors a worker-relative age at server receipt, tolerating clock skew.
 */
export function computeCatalogHealthAge(
  observedAt: number,
  eventAt: number,
  receivedAt: number,
  serverObservedAt: number,
): number {
  if (eventAt <= 0) return -1;
  return Math.max(0, observedAt - eventAt) + Math.max(0, serverObservedAt - receivedAt);
}

function selectTargetComputer(
  computers: JSONValue[],
  target: ModelCatalogTarget,
): JSONObject | undefined {
  let matched: JSONObject | undefined;
  let matchedGen = 0;

  for (const raw of computers) {
    const comp = asObject(raw);
    if (!comp) continue;
    const bindingId = asString(comp.binding_id);
    const generation = asNumber(comp.generation);
    if (!bindingId || generation === undefined || !Number.isInteger(generation) || generation <= 0) {
      continue;
    }
    if (bindingId !== target.bindingId) continue;
    if (target.generation !== undefined && generation !== target.generation) continue;

    if (!matched || generation > matchedGen) {
      matched = comp;
      matchedGen = generation;
    }
  }

  return matched;
}

/**
 * Extracts eligible authenticated model choices for `target` and `provider` from an
 * `agent model-options` payload (`domain.AgentModelOptions`), mirroring `fdn`'s
 * `ComputerModelOptions.Allows` and `ValidateProviderCatalog` checks:
 * - matches `agent_id` and intended computer `binding_id` (and `generation` when known)
 * - requires non-stale server receipt (`stale === false`, `0 <= server_observed_at - received_at <= 90`)
 * - accounts for local elapsed time since `options.loadedAtMs` when provided
 * - reads `observation.providers` (version 1) by exact `provider`
 * - requires `authentication === "authenticated"`, empty `problem_code` / `model_problem`,
 *   and fresh provider observation (`HealthAge <= 90`, including elapsed time since load)
 * - never falls back to other computers, stale/unverified/signed-out catalogs, or legacy top-level `providers`.
 */
export function resolveEligibleModelOptions(
  catalogValue: JSONValue | undefined,
  target: ModelCatalogTarget | null,
  provider: string,
  options?: ModelCatalogFreshnessOptions,
): ModelCatalogResolution {
  if (!target || !target.agentId || !target.bindingId) {
    return { models: [], status: "no-target" };
  }
  if (!provider) {
    return { models: [], status: "provider-missing" };
  }

  const root = asObject(catalogValue);
  if (!root) {
    return { models: [], status: "missing-catalog" };
  }

  const catalogAgentId = asString(root.agent_id);
  if (!catalogAgentId || catalogAgentId !== target.agentId) {
    return { models: [], status: "different-computer" };
  }

  const computers = asArray(root.computers);
  if (!computers || computers.length === 0) {
    return { models: [], status: "missing-catalog" };
  }

  const computer = selectTargetComputer(computers, target);
  if (!computer) {
    return { models: [], status: "different-computer" };
  }

  let hasLoadAnchor = false;
  let loadedAtMs = 0;
  let elapsedMs = 0;
  if (options?.loadedAtMs !== undefined) {
    if (!Number.isFinite(options.loadedAtMs) || options.loadedAtMs <= 0) {
      return { models: [], status: "stale" };
    }
    const evalNowMs = options.nowMs ?? Date.now();
    if (!Number.isFinite(evalNowMs)) {
      return { models: [], status: "stale" };
    }
    hasLoadAnchor = true;
    loadedAtMs = options.loadedAtMs;
    elapsedMs = Math.max(0, evalNowMs - loadedAtMs);
  }
  const freshWindowMs = PROVIDER_CATALOG_FRESH_SECONDS * 1000;

  const serverObservedAt = asNumber(root.server_observed_at);
  const receivedAt = asNumber(computer.received_at);
  const stale = asBool(computer.stale);

  if (
    stale !== false ||
    serverObservedAt === undefined ||
    serverObservedAt <= 0 ||
    receivedAt === undefined ||
    receivedAt <= 0 ||
    serverObservedAt < receivedAt
  ) {
    return { models: [], status: "stale" };
  }

  const receiptAgeAtLoadMs = (serverObservedAt - receivedAt) * 1000;
  if (receiptAgeAtLoadMs + elapsedMs > freshWindowMs) {
    return { models: [], status: "stale" };
  }

  const observation = asObject(computer.observation);
  if (!observation) {
    return { models: [], status: "missing-catalog" };
  }

  const obsVersion = asNumber(observation.version);
  const obsObservedAt = asNumber(observation.observed_at);
  if (obsVersion !== PROVIDER_CATALOG_VERSION) {
    return { models: [], status: "missing-catalog" };
  }
  if (obsObservedAt === undefined || obsObservedAt <= 0) {
    return { models: [], status: "stale" };
  }

  const providers = asArray(observation.providers);
  if (!providers) {
    return { models: [], status: "provider-missing" };
  }

  const providerEntry = providers
    .map((entry) => asObject(entry))
    .find((entry) => asString(entry?.provider) === provider);

  if (!providerEntry) {
    return { models: [], status: "provider-missing" };
  }

  const authentication = asString(providerEntry.authentication);
  if (authentication !== "authenticated") {
    return { models: [], status: "unauthenticated" };
  }

  const problemCode = asString(providerEntry.problem_code) ?? "";
  if (problemCode !== "") {
    return { models: [], status: "provider-problem" };
  }

  const modelProblem = asString(providerEntry.model_problem) ?? "";
  if (modelProblem !== "") {
    return { models: [], status: "model-problem" };
  }

  const providerObservedAt = asNumber(providerEntry.observed_at);
  if (
    providerObservedAt === undefined ||
    providerObservedAt <= 0 ||
    providerObservedAt > obsObservedAt
  ) {
    return { models: [], status: "stale" };
  }

  const initialHealthAge = computeCatalogHealthAge(
    obsObservedAt,
    providerObservedAt,
    receivedAt,
    serverObservedAt,
  );
  if (initialHealthAge < 0) {
    return { models: [], status: "stale" };
  }
  const healthAgeAtLoadMs = initialHealthAge * 1000;
  if (healthAgeAtLoadMs + elapsedMs > freshWindowMs) {
    return { models: [], status: "stale" };
  }

  const rawModels = asArray(providerEntry.models) ?? [];
  const models: string[] = [];
  const seen = new Set<string>();
  for (const item of rawModels) {
    const modelId = asString(item);
    if (!modelId || modelId.trim() === "" || seen.has(modelId)) continue;
    seen.add(modelId);
    models.push(modelId);
  }

  const matchedComputer: MatchedModelCatalogComputer = {
    bindingId: asString(computer.binding_id)!,
    deviceName: asString(computer.device_name),
    generation: asNumber(computer.generation)!,
    receivedAt,
  };

  const initialAgeMs = Math.max(receiptAgeAtLoadMs, healthAgeAtLoadMs);
  const expiresAtMs = hasLoadAnchor
    ? loadedAtMs + Math.max(0, freshWindowMs - initialAgeMs)
    : undefined;

  if (models.length === 0) {
    return expiresAtMs !== undefined
      ? { models: [], matchedComputer, status: "no-models", expiresAtMs }
      : { models: [], matchedComputer, status: "no-models" };
  }

  return expiresAtMs !== undefined
    ? { models, matchedComputer, status: "eligible", expiresAtMs }
    : { models, matchedComputer, status: "eligible" };
}

/**
 * Reconciles the current selected model against the eligible catalog:
 * keeps the selection if it is still valid, otherwise falls back to "" (Provider session default).
 */
export function reconcileSelectedModel(
  selectedModel: string,
  eligibleModels: readonly string[],
): string {
  if (!selectedModel) return "";
  return eligibleModels.includes(selectedModel) ? selectedModel : "";
}

/**
 * Concise, human-readable hint explaining why only the session default is offered.
 */
export function modelCatalogHint(params: {
  loading: boolean;
  failure?: string;
  status: ModelCatalogStatus;
}): string | null {
  if (params.loading) return "Checking authenticated model catalog...";
  if (params.failure) return "Could not load model catalog; using provider session default.";
  switch (params.status) {
    case "eligible":
      return null;
    case "no-target":
      return "Assign an agent to load computer-specific model choices.";
    case "stale":
      return "Reported catalog is stale; only provider session default is available.";
    case "unauthenticated":
      return "Provider is not freshly authenticated; only provider session default is available.";
    case "different-computer":
      return "No fresh catalog matches this computer; only provider session default is available.";
    case "provider-problem":
    case "model-problem":
      return "Provider catalog reported a problem; only provider session default is available.";
    case "missing-catalog":
    case "provider-missing":
    case "no-models":
      return "No fresh authenticated models reported; using provider session default.";
  }
}
