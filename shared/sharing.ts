import type {
  AgentSnapshot,
  JSONObject,
  JSONValue,
  ResourceState,
} from "./types.js";
import { asArray, asBool, asNumber, asObject, asString, extractItems } from "./types.js";

export interface ConfiguredScreen {
  id: string;
  name: string;
  scope: "screen" | "desktop";
  width: number;
  height: number;
  primary: boolean;
  applications: string[];
}

export interface PublishedTerminal {
  id: string;
  name: string;
  generation: string;
  kind: "shell" | "execution";
  can_input: boolean;
  protected: boolean;
}

export interface TargetSharingState {
  agent_id: string;
  terminals: PublishedTerminal[];
  terminal_id: string;
  screen_id: string;
  terminal_backend: string;
  terminal_status: string;
  screen_status: string;
  protected: boolean;
  follow_execution: boolean;
  revision: number;
  selection_revision: number;
  updated_at: number;
  server_observed_at: number;
}

export interface SharingSessionRecord {
  id: string;
  requester_id: string;
  target_id: string;
  project_id: string;
  mode: string;
  purpose: string;
  provider: string;
  reason: string;
  state: string;
  open_requested: boolean;
  expires_at: number;
  revision: number;
  created_at: number;
  grant_id: string;
  screen_id: string;
  application_id: string;
  desktop_fallback: boolean;
  terminal_id: string;
  selection_revision: number;
  input_requested_by: string;
  input_granted: boolean;
  input_lease_id: string;
  parent_session_id: string;
  input_epoch: number;
  server_observed_at: number;
}

export interface AssistanceGrantRecord {
  id: string;
  requester_id: string;
  target_id: string;
  project_id: string;
  mode: string;
  purpose: string;
  provider: string;
  active: boolean;
  revision: number;
  created_by: string;
  created_at: number;
  updated_at: number;
  reason: string;
  screen_id: string;
  application_id: string;
  desktop_fallback: boolean;
  expires_at: number;
}

export type InputLeaseStatus = "granted" | "pending" | "released";

export interface ExpirySummary {
  permanent: boolean;
  expired: boolean;
  expiresAt: number;
  expiresAtMs: number | null;
  remainingSeconds: number | null;
  label: string;
}

export interface SessionWithExpiry {
  session: SharingSessionRecord;
  expiry: ExpirySummary;
}

export interface InputLeaseWithExpiry extends SessionWithExpiry {
  status: InputLeaseStatus;
}

export interface GrantWithExpiry {
  grant: AssistanceGrantRecord;
  expiry: ExpirySummary;
}

export interface PartitionedTargetSharing {
  activeViewers: SessionWithExpiry[];
  inputLeases: InputLeaseWithExpiry[];
  sharingApprovals: GrantWithExpiry[];
  assistanceGrants: GrantWithExpiry[];
  otherTargetGrantCount: number;
  hasActiveInputGrant: boolean;
  referenceNowSec: number;
  nextExpiryAtMs: number | null;
}

const LIVE_VIEWER_STATES = new Set(["consented", "active"]);
const LIVE_LEASE_STATES = new Set(["requested", "consented", "active"]);

export function extractConfiguredScreens(agent: JSONObject | undefined): ConfiguredScreen[] {
  const raw = asArray(agent?.screens);
  if (!raw) return [];
  const screens: ConfiguredScreen[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const obj = asObject(item);
    if (!obj) continue;
    const id = asString(obj.id)?.trim() ?? "";
    const scope = asString(obj.scope);
    const width = asNumber(obj.width);
    const height = asNumber(obj.height);
    if (
      !id ||
      seen.has(id) ||
      (scope !== "screen" && scope !== "desktop") ||
      width === undefined ||
      height === undefined ||
      width < 1 ||
      height < 1
    ) {
      continue;
    }
    seen.add(id);
    const name = asString(obj.name)?.trim() || id;
    const applications = (asArray(obj.applications) ?? [])
      .map((a) => asString(a)?.trim() ?? "")
      .filter(Boolean);
    screens.push({
      id,
      name,
      scope,
      width,
      height,
      primary: asBool(obj.primary) === true,
      applications,
    });
  }
  return screens;
}

export function hasConfiguredVncScreen(screens: ConfiguredScreen[]): boolean {
  return screens.length > 0;
}

export function parseTargetSharing(
  value: JSONValue | undefined,
  expectedAgentId: string,
): TargetSharingState | null {
  if (!expectedAgentId) return null;
  const obj = asObject(value);
  if (!obj) return null;
  const agentId = asString(obj.agent_id) ?? "";
  if (agentId !== expectedAgentId) return null;

  const rawTerminals = asArray(obj.terminals) ?? [];
  const terminals: PublishedTerminal[] = [];
  const seenTerminals = new Set<string>();
  for (const item of rawTerminals) {
    const t = asObject(item);
    if (!t) continue;
    const id = asString(t.id)?.trim() ?? "";
    if (!id || seenTerminals.has(id)) continue;
    seenTerminals.add(id);
    const rawKind = asString(t.kind);
    const kind: "shell" | "execution" = rawKind === "execution" ? "execution" : "shell";
    terminals.push({
      id,
      name: asString(t.name)?.trim() || id,
      generation: asString(t.generation) ?? "",
      kind,
      can_input: kind === "execution" ? false : asBool(t.can_input) === true,
      protected: asBool(t.protected) === true,
    });
  }

  return {
    agent_id: agentId,
    terminals,
    terminal_id: asString(obj.terminal_id) ?? "",
    screen_id: asString(obj.screen_id) ?? "",
    terminal_backend: asString(obj.terminal_backend) ?? "",
    terminal_status: asString(obj.terminal_status) ?? "",
    screen_status: asString(obj.screen_status) ?? "",
    protected: asBool(obj.protected) === true,
    follow_execution: asBool(obj.follow_execution) === true,
    revision: asNumber(obj.revision) ?? 0,
    selection_revision: asNumber(obj.selection_revision) ?? 0,
    updated_at: asNumber(obj.updated_at) ?? 0,
    server_observed_at: asNumber(obj.server_observed_at) ?? 0,
  };
}

export function parseSessionRecord(raw: JSONObject): SharingSessionRecord | null {
  const id = asString(raw.id)?.trim() ?? "";
  const target_id = asString(raw.target_id)?.trim() ?? "";
  const purpose = asString(raw.purpose)?.trim() ?? "";
  const state = asString(raw.state)?.trim() ?? "";
  if (!id || !target_id || !purpose || !state) return null;

  return {
    id,
    requester_id: asString(raw.requester_id) ?? "",
    target_id,
    project_id: asString(raw.project_id) ?? "",
    mode: asString(raw.mode) ?? "",
    purpose,
    provider: asString(raw.provider) ?? "",
    reason: asString(raw.reason) ?? "",
    state,
    open_requested: asBool(raw.open_requested) === true,
    expires_at: asNumber(raw.expires_at) ?? 0,
    revision: asNumber(raw.revision) ?? 0,
    created_at: asNumber(raw.created_at) ?? 0,
    grant_id: asString(raw.grant_id) ?? "",
    screen_id: asString(raw.screen_id) ?? "",
    application_id: asString(raw.application_id) ?? "",
    desktop_fallback: asBool(raw.desktop_fallback) === true,
    terminal_id: asString(raw.terminal_id) ?? "",
    selection_revision: asNumber(raw.selection_revision) ?? 0,
    input_requested_by: asString(raw.input_requested_by) ?? "",
    input_granted: asBool(raw.input_granted) === true,
    input_lease_id: asString(raw.input_lease_id) ?? "",
    parent_session_id: asString(raw.parent_session_id) ?? "",
    input_epoch: asNumber(raw.input_epoch) ?? 0,
    server_observed_at: asNumber(raw.server_observed_at) ?? 0,
  };
}

export function parseGrantRecord(raw: JSONObject): AssistanceGrantRecord | null {
  const id = asString(raw.id)?.trim() ?? "";
  const target_id = (asString(raw.target_id) ?? asString(raw.agent_id) ?? "").trim();
  const mode = asString(raw.mode)?.trim() ?? "";
  const purpose = asString(raw.purpose)?.trim() || "authentication";
  if (!id || !target_id || !mode) return null;

  return {
    id,
    requester_id: asString(raw.requester_id) ?? "",
    target_id,
    project_id: asString(raw.project_id) ?? "",
    mode,
    purpose,
    provider: asString(raw.provider) ?? "",
    active: asBool(raw.active) === true,
    revision: asNumber(raw.revision) ?? 0,
    created_by: asString(raw.created_by) ?? "",
    created_at: asNumber(raw.created_at) ?? 0,
    updated_at: asNumber(raw.updated_at) ?? 0,
    reason: asString(raw.reason) ?? "",
    screen_id: asString(raw.screen_id) ?? "",
    application_id: asString(raw.application_id) ?? "",
    desktop_fallback: asBool(raw.desktop_fallback) === true,
    expires_at: asNumber(raw.expires_at) ?? 0,
  };
}

export function formatDurationCompact(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  if (total >= 3600) {
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  if (total >= 60) {
    const minutes = Math.floor(total / 60);
    const rem = total % 60;
    return minutes < 10 && rem > 0 ? `${minutes}m ${rem}s` : `${minutes}m`;
  }
  return `${total}s`;
}

export function effectiveServerNowSeconds(
  serverObservedAt: number,
  loadedAtMs: number | undefined,
  nowMs: number,
): number {
  if (serverObservedAt > 0) {
    const elapsedSec =
      loadedAtMs !== undefined ? Math.max(0, Math.floor((nowMs - loadedAtMs) / 1000)) : 0;
    return serverObservedAt + elapsedSec;
  }
  return Math.floor(nowMs / 1000);
}

export function computeServerRelativeDeadlineMs(
  expiresAtSec: number,
  serverObservedAtSec: number,
  loadedAtMs: number | undefined,
): number | null {
  if (expiresAtSec <= 0) return null;
  if (serverObservedAtSec > 0) {
    if (loadedAtMs === undefined) return null;
    const ttlSec = Math.max(0, Math.ceil(expiresAtSec - serverObservedAtSec));
    return loadedAtMs + ttlSec * 1000;
  }
  return Math.ceil(expiresAtSec) * 1000;
}

export function classifyInputLeaseStatus(session: SharingSessionRecord): InputLeaseStatus {
  if (session.input_granted) return "granted";
  if (session.input_requested_by) return "pending";
  return "released";
}

export function describeSessionExpiry(
  session: SharingSessionRecord,
  loadedAtMs: number | undefined,
  nowMs: number,
): ExpirySummary {
  const isSharingOrLease =
    session.purpose === "sharing" || session.purpose === "sharing-input";
  if (isSharingOrLease && !session.grant_id && session.expires_at === 0) {
    return {
      permanent: true,
      expired: false,
      expiresAt: 0,
      expiresAtMs: null,
      remainingSeconds: null,
      label: "No timed expiry (permanent)",
    };
  }
  if (session.expires_at <= 0) {
    return {
      permanent: false,
      expired: true,
      expiresAt: 0,
      expiresAtMs: null,
      remainingSeconds: 0,
      label: "Expired",
    };
  }
  const expiresAtMs = computeServerRelativeDeadlineMs(
    session.expires_at,
    session.server_observed_at,
    loadedAtMs,
  );
  const refNow = effectiveServerNowSeconds(session.server_observed_at, loadedAtMs, nowMs);
  const remaining = session.expires_at - refNow;
  if (remaining <= 0) {
    return {
      permanent: false,
      expired: true,
      expiresAt: session.expires_at,
      expiresAtMs,
      remainingSeconds: 0,
      label: "Expired",
    };
  }
  return {
    permanent: false,
    expired: false,
    expiresAt: session.expires_at,
    expiresAtMs,
    remainingSeconds: remaining,
    label: `${formatDurationCompact(remaining)} left`,
  };
}

export function describeGrantExpiry(
  grant: AssistanceGrantRecord,
  referenceNowSec: number,
  referenceServerObservedAtSec = 0,
  referenceLoadedAtMs?: number,
): ExpirySummary {
  if (grant.purpose !== "sharing" && grant.expires_at === 0) {
    return {
      permanent: true,
      expired: false,
      expiresAt: 0,
      expiresAtMs: null,
      remainingSeconds: null,
      label: "Until revoked (no timed expiry)",
    };
  }
  if (grant.expires_at <= 0) {
    return {
      permanent: false,
      expired: true,
      expiresAt: 0,
      expiresAtMs: null,
      remainingSeconds: 0,
      label: "Expired",
    };
  }
  const expiresAtMs = computeServerRelativeDeadlineMs(
    grant.expires_at,
    referenceServerObservedAtSec,
    referenceLoadedAtMs,
  );
  const remaining = grant.expires_at - referenceNowSec;
  if (remaining <= 0) {
    return {
      permanent: false,
      expired: true,
      expiresAt: grant.expires_at,
      expiresAtMs,
      remainingSeconds: 0,
      label: "Expired",
    };
  }
  return {
    permanent: false,
    expired: false,
    expiresAt: grant.expires_at,
    expiresAtMs,
    remainingSeconds: remaining,
    label: `${formatDurationCompact(remaining)} left`,
  };
}

export function canActorSelectTargetResources(
  actor: AgentSnapshot | undefined,
  targetAgentId: string,
): boolean {
  return Boolean(
    actor && actor.active && targetAgentId && (actor.founder || actor.id === targetAgentId),
  );
}

export function canActorInspectTargetSharingSessions(
  actor: AgentSnapshot | undefined,
  targetAgentId: string,
): boolean {
  return canActorSelectTargetResources(actor, targetAgentId);
}

export function resolveFreshestTargetAgent(
  targetAgentId: string,
  agentsResource: ResourceState,
  agentResource: ResourceState,
): JSONObject | undefined {
  if (!targetAgentId) return undefined;
  if (
    agentResource.failureCode === "not-found" ||
    agentResource.failureCode === "permission-denied"
  ) {
    return undefined;
  }
  const singleObj =
    !agentResource.failure ? asObject(agentResource.value) : undefined;
  const matchingSingle =
    singleObj && asString(singleObj.id) === targetAgentId ? singleObj : undefined;

  const listObj = extractItems(agentsResource.value).find(
    (a) => asString(a.id) === targetAgentId,
  );

  if (matchingSingle && listObj) {
    return (agentResource.loadedAt ?? 0) >= (agentsResource.loadedAt ?? 0)
      ? matchingSingle
      : listObj;
  }
  return matchingSingle ?? listObj;
}

export function isAuthorizationClearedFailure(code: string | undefined): boolean {
  return code === "permission-denied" || code === "not-found";
}

export function partitionTargetSharingRecords(params: {
  targetAgentId: string;
  actor: AgentSnapshot | undefined;
  sharing: TargetSharingState | null;
  sharingState: ResourceState;
  sharingSessionsState: ResourceState;
  sessionsState: ResourceState;
  grantsState: ResourceState;
  nowMs: number;
}): PartitionedTargetSharing {
  const {
    targetAgentId,
    actor,
    sharing,
    sharingState,
    sharingSessionsState,
    sessionsState,
    grantsState,
    nowMs,
  } = params;

  const canInspectAll = canActorInspectTargetSharingSessions(actor, targetAgentId);
  const sharingDenied = isAuthorizationClearedFailure(sharingState.failureCode);

  const viewerSourceState = canInspectAll ? sharingSessionsState : sessionsState;
  const rawViewerItems =
    !viewerSourceState.failure && (!sharingDenied || canInspectAll)
      ? extractItems(viewerSourceState.value)
      : [];
  const rawSessionItems =
    !sessionsState.failure && (!sharingDenied || canInspectAll)
      ? extractItems(sessionsState.value)
      : [];

  const parsedViewers = rawViewerItems
    .map(parseSessionRecord)
    .filter((s): s is SharingSessionRecord => s !== null);
  const parsedOwnSessions = rawSessionItems
    .map(parseSessionRecord)
    .filter((s): s is SharingSessionRecord => s !== null);

  let referenceServerObservedAt = 0;
  let referenceLoadedAtMs: number | undefined;
  let referenceNowSec = Math.floor(nowMs / 1000);
  if (sharing && sharing.server_observed_at > 0) {
    referenceServerObservedAt = sharing.server_observed_at;
    referenceLoadedAtMs = sharingState.loadedAt;
    referenceNowSec = effectiveServerNowSeconds(
      referenceServerObservedAt,
      referenceLoadedAtMs,
      nowMs,
    );
  } else {
    const observedSession =
      parsedViewers.find((s) => s.server_observed_at > 0) ??
      parsedOwnSessions.find((s) => s.server_observed_at > 0);
    if (observedSession) {
      referenceServerObservedAt = observedSession.server_observed_at;
      referenceLoadedAtMs = parsedViewers.includes(observedSession)
        ? viewerSourceState.loadedAt
        : sessionsState.loadedAt;
      referenceNowSec = effectiveServerNowSeconds(
        referenceServerObservedAt,
        referenceLoadedAtMs,
        nowMs,
      );
    }
  }

  let nextExpiryAtMs: number | null = null;
  const trackDeadline = (expiry: ExpirySummary) => {
    if (expiry.permanent || expiry.expired || expiry.expiresAtMs === null) return;
    nextExpiryAtMs =
      nextExpiryAtMs === null ? expiry.expiresAtMs : Math.min(nextExpiryAtMs, expiry.expiresAtMs);
  };

  const rawGrants =
    !grantsState.failure && grantsState.value !== undefined
      ? extractItems(grantsState.value)
      : [];
  const grantsAuthoritative =
    grantsState.loadedAt !== undefined &&
    !grantsState.failure &&
    rawGrants.length < 200;

  const parsedGrants = rawGrants
    .map(parseGrantRecord)
    .filter((g): g is AssistanceGrantRecord => g !== null);

  const activeGrantIds = new Set<string>();
  const sharingApprovals: GrantWithExpiry[] = [];
  const assistanceGrants: GrantWithExpiry[] = [];
  let otherTargetGrantCount = 0;

  for (const grant of parsedGrants) {
    const expiry = describeGrantExpiry(
      grant,
      referenceNowSec,
      referenceServerObservedAt,
      referenceLoadedAtMs,
    );
    const isCurrentlyActive = grant.active && !expiry.expired;
    if (isCurrentlyActive) {
      activeGrantIds.add(grant.id);
      trackDeadline(expiry);
    }
    if (grant.target_id !== targetAgentId) {
      if (isCurrentlyActive) otherTargetGrantCount += 1;
      continue;
    }
    if (grant.purpose === "sharing") {
      if (isCurrentlyActive) {
        sharingApprovals.push({ grant, expiry });
      }
    } else if (isCurrentlyActive) {
      assistanceGrants.push({ grant, expiry });
    }
  }

  const seenViewerIds = new Set<string>();
  const activeViewers: SessionWithExpiry[] = [];
  for (const session of parsedViewers) {
    if (seenViewerIds.has(session.id)) continue;
    if (session.target_id !== targetAgentId) continue;
    if (session.purpose !== "sharing") continue;
    if (!LIVE_VIEWER_STATES.has(session.state)) continue;
    const expiry = describeSessionExpiry(session, viewerSourceState.loadedAt, nowMs);
    if (expiry.expired) continue;
    if (session.grant_id && grantsAuthoritative && !activeGrantIds.has(session.grant_id)) {
      continue;
    }
    seenViewerIds.add(session.id);
    trackDeadline(expiry);
    activeViewers.push({ session, expiry });
  }

  const seenLeaseIds = new Set<string>();
  const inputLeases: InputLeaseWithExpiry[] = [];
  for (const session of parsedOwnSessions) {
    if (seenLeaseIds.has(session.id)) continue;
    if (session.target_id !== targetAgentId) continue;
    if (session.purpose !== "sharing-input") continue;
    if (!LIVE_LEASE_STATES.has(session.state)) continue;
    const expiry = describeSessionExpiry(session, sessionsState.loadedAt, nowMs);
    if (expiry.expired) continue;
    if (session.grant_id && grantsAuthoritative && !activeGrantIds.has(session.grant_id)) {
      continue;
    }
    seenLeaseIds.add(session.id);
    trackDeadline(expiry);
    inputLeases.push({
      session,
      expiry,
      status: classifyInputLeaseStatus(session),
    });
  }

  const hasActiveInputGrant =
    activeViewers.some((item) => item.session.input_granted) ||
    inputLeases.some((item) => item.session.input_granted);

  return {
    activeViewers,
    inputLeases,
    sharingApprovals,
    assistanceGrants,
    otherTargetGrantCount,
    hasActiveInputGrant,
    referenceNowSec,
    nextExpiryAtMs,
  };
}
