import type { AgentSnapshot, JSONObject, ProtectedTerminalRequest } from "./types.js";
import { asBool, asNumber, asString } from "./types.js";

export type VncConnectionState = "connecting" | "connected" | "disconnected" | "exited";

export type VncInputPhase =
  | "not_applicable"
  | "delegate_view_only"
  | "protected_view"
  | "unavailable"
  | "view_only"
  | "pending_ack"
  | "granted"
  | "denied"
  | "disconnected"
  | "expired";

export type VncInputActionKind = "request" | "cancel" | "release";

export interface VncInputAction {
  kind: VncInputActionKind;
  label: string;
  enabled: boolean;
  disabledReason?: string;
}

export interface VncRequestContext {
  isVnc: boolean;
  commandKind: "sharing" | "assistance" | "other";
  operationId?: string;
  targetAgentId?: string;
  sessionId?: string;
  grantId?: string;
  sessionPurpose: "sharing" | "authentication" | "terminal" | "unknown";
  explicitProtected: boolean;
}

export interface VncInputDerivedState {
  controlGranted: boolean;
  viewOnly: boolean;
  offerInputControl: boolean;
  phase: VncInputPhase;
  badgeText: string;
  statusDetail: string;
  action: VncInputAction | null;
  sessionId?: string;
  leaseId?: string;
  viewerActive: boolean;
  expired: boolean;
  protectedView: boolean;
  delegateView: boolean;
}

export interface DeriveVncInputStateInput {
  request: ProtectedTerminalRequest;
  actor: AgentSnapshot | undefined;
  connected: boolean;
  preview: boolean;
  connectionState: VncConnectionState;
  exitedCode?: number | null;
  session: JSONObject | null;
  sessionObservedAtMs?: number;
  sessionError?: string | null;
  lease: JSONObject | null;
  leaseObservedAtMs?: number;
  leaseError?: string | null;
  sharing?: JSONObject | null;
  allSessions?: JSONObject[];
  actionPending?: "request" | "release" | null;
  lastRejection?: string | null;
  nowMs?: number;
}

const TERMINAL_SESSION_STATES = new Set(["denied", "revoked", "closed", "expired", "failed"]);
const LIVE_SESSION_STATES = new Set(["consented", "active"]);
const GLOBAL_VALUE_FLAGS = new Set(["--config", "--operation-id", "--timeout", "--expected-rev"]);
const GLOBAL_BOOL_FLAGS = new Set(["--json", "--non-interactive", "--version"]);

function readFlagValue(args: string[], index: number): { value?: string; nextIndex: number } {
  const token = args[index];
  const eq = token.indexOf("=");
  if (eq !== -1) {
    return { value: token.slice(eq + 1), nextIndex: index + 1 };
  }
  if (index + 1 < args.length) {
    return { value: args[index + 1], nextIndex: index + 2 };
  }
  return { value: undefined, nextIndex: index + 1 };
}

export function parseVncRequestContext(request: ProtectedTerminalRequest): VncRequestContext {
  const args = request.command ?? [];
  let idx = 0;
  let cmdOperationId: string | undefined;

  while (idx < args.length && args[idx].startsWith("-")) {
    const token = args[idx];
    const flagName = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
    if (GLOBAL_VALUE_FLAGS.has(flagName)) {
      const { value, nextIndex } = readFlagValue(args, idx);
      if (flagName === "--operation-id" && value) {
        cmdOperationId = value;
      }
      idx = nextIndex;
    } else if (GLOBAL_BOOL_FLAGS.has(flagName)) {
      idx += 1;
    } else {
      break;
    }
  }

  const group = args[idx];
  const leaf = args[idx + 1];
  const rest = args.slice(idx + 2);

  let commandKind: "sharing" | "assistance" | "other" = "other";
  let cmdTargetAgentId: string | undefined;
  let cmdGrantId: string | undefined;

  if (group === "share" && (leaf === "open" || leaf === "request")) {
    commandKind = "sharing";
    for (let i = 0; i < rest.length; i++) {
      const tok = rest[i];
      if (tok === "--grant" || tok.startsWith("--grant=")) {
        const parsed = readFlagValue(rest, i);
        if (parsed.value) cmdGrantId = parsed.value;
        i = parsed.nextIndex - 1;
      } else if (tok.startsWith("--")) {
        if (!tok.includes("=") && i + 1 < rest.length && !rest[i + 1].startsWith("-")) {
          i += 1;
        }
      } else if (!cmdTargetAgentId) {
        cmdTargetAgentId = tok;
      }
    }
  } else if (group === "assistance" && leaf === "open") {
    commandKind = "assistance";
    for (let i = 0; i < rest.length; i++) {
      const tok = rest[i];
      if (tok.startsWith("--")) {
        if (!tok.includes("=") && i + 1 < rest.length && !rest[i + 1].startsWith("-")) {
          i += 1;
        }
      } else if (!cmdGrantId) {
        cmdGrantId = tok;
      }
    }
  }

  const sessionPurpose: "sharing" | "authentication" | "terminal" | "unknown" =
    request.sessionPurpose ??
    (commandKind === "sharing"
      ? "sharing"
      : commandKind === "assistance"
        ? "authentication"
        : "unknown");

  const explicitProtected =
    request.protectedView === true ||
    commandKind === "assistance" ||
    sessionPurpose === "authentication";

  return {
    isVnc: request.mode === "vnc",
    commandKind,
    operationId: request.operationId ?? cmdOperationId,
    targetAgentId: request.targetAgentId ?? cmdTargetAgentId,
    sessionId: request.sessionId,
    grantId: request.grantId ?? cmdGrantId,
    sessionPurpose,
    explicitProtected,
  };
}

export function isSessionRecordExpired(
  record: JSONObject | null | undefined,
  nowMs: number,
  observedAtMs?: number,
): boolean {
  if (!record) return false;
  if (asString(record.state) === "expired") return true;
  const expiresAt = asNumber(record.expires_at) ?? 0;
  if (expiresAt <= 0) return false;
  const serverObservedAt = asNumber(record.server_observed_at) ?? 0;
  if (serverObservedAt > 0) {
    const elapsedSec =
      observedAtMs !== undefined && Number.isFinite(observedAtMs)
        ? Math.max(0, Math.floor((nowMs - observedAtMs) / 1000))
        : 0;
    return expiresAt <= serverObservedAt + elapsedSec;
  }
  return expiresAt <= Math.floor(nowMs / 1000);
}

export function pickFresherSessionRecord(
  direct: JSONObject | null | undefined,
  listed: JSONObject | null | undefined,
): JSONObject | null {
  if (!direct && !listed) return null;
  if (!direct) return listed ?? null;
  if (!listed) return direct;

  const directRev = asNumber(direct.revision) ?? 0;
  const listedRev = asNumber(listed.revision) ?? 0;
  if (directRev !== listedRev) {
    return directRev > listedRev ? direct : listed;
  }

  const directTerminal = TERMINAL_SESSION_STATES.has(asString(direct.state) ?? "");
  const listedTerminal = TERMINAL_SESSION_STATES.has(asString(listed.state) ?? "");
  if (directTerminal !== listedTerminal) {
    return directTerminal ? direct : listed;
  }

  const directObs = asNumber(direct.server_observed_at) ?? 0;
  const listedObs = asNumber(listed.server_observed_at) ?? 0;
  if (directObs !== listedObs) {
    return directObs > listedObs ? direct : listed;
  }

  return direct;
}

export interface ResolveVncSessionParams {
  context: VncRequestContext;
  actorId?: string;
  isFounder?: boolean;
  pinnedSessionId?: string;
  directSession?: JSONObject | null;
  directSessionObservedAtMs?: number;
  trackedLeaseId?: string;
  directLease?: JSONObject | null;
  directLeaseObservedAtMs?: number;
  sessionsList: JSONObject[];
  sessionsListObservedAtMs?: number;
  sharingSessionsList: JSONObject[];
  sharingSessionsListObservedAtMs?: number;
}

export interface ResolvedVncSessionPair {
  session: JSONObject | null;
  sessionId?: string;
  sessionObservedAtMs?: number;
  lease: JSONObject | null;
  leaseId?: string;
  leaseObservedAtMs?: number;
}

interface TimestampedSession {
  record: JSONObject;
  observedAtMs?: number;
}

function pickFresherTimestamped(
  a: TimestampedSession | null,
  b: TimestampedSession | null,
): TimestampedSession | null {
  if (!a && !b) return null;
  if (!a) return b;
  if (!b) return a;
  const winner = pickFresherSessionRecord(a.record, b.record);
  return winner === b.record ? b : a;
}

export function resolveVncSessionAndLease(params: ResolveVncSessionParams): ResolvedVncSessionPair {
  const {
    context,
    actorId,
    isFounder,
    pinnedSessionId,
    directSession,
    directSessionObservedAtMs,
    trackedLeaseId,
    directLease,
    directLeaseObservedAtMs,
    sessionsList,
    sessionsListObservedAtMs,
    sharingSessionsList,
    sharingSessionsListObservedAtMs,
  } = params;

  const byId = new Map<string, TimestampedSession>();
  const addEntry = (item: JSONObject, observedAtMs?: number) => {
    const id = asString(item.id);
    if (!id) return;
    const next: TimestampedSession = { record: item, observedAtMs };
    const prev = byId.get(id) ?? null;
    const picked = pickFresherTimestamped(next, prev);
    if (picked) byId.set(id, picked);
  };
  for (const item of sessionsList) addEntry(item, sessionsListObservedAtMs);
  for (const item of sharingSessionsList) addEntry(item, sharingSessionsListObservedAtMs);

  const targetSessionId = context.sessionId ?? pinnedSessionId;
  let pickedSession: TimestampedSession | null = null;

  if (targetSessionId) {
    const fromDirect =
      directSession && asString(directSession.id) === targetSessionId
        ? { record: directSession, observedAtMs: directSessionObservedAtMs }
        : null;
    const fromList = byId.get(targetSessionId) ?? null;
    pickedSession = pickFresherTimestamped(fromDirect, fromList);
  } else if (directSession && asString(directSession.id)) {
    const directId = asString(directSession.id)!;
    pickedSession = pickFresherTimestamped(
      { record: directSession, observedAtMs: directSessionObservedAtMs },
      byId.get(directId) ?? null,
    );
  } else {
    const candidates = Array.from(byId.values()).filter(({ record: s }) => {
      if (asString(s.mode) !== "vnc") return false;
      const purpose = asString(s.purpose) ?? "";
      if (purpose === "sharing-input") return false;
      const state = asString(s.state) ?? "";
      if (TERMINAL_SESSION_STATES.has(state)) return false;

      if (context.commandKind === "assistance" || context.sessionPurpose === "authentication") {
        if (purpose !== "authentication" && purpose !== "terminal") return false;
        if (context.grantId && asString(s.grant_id) !== context.grantId) return false;
      } else {
        if (purpose !== "sharing") return false;
        if (context.grantId) {
          if (asString(s.grant_id) !== context.grantId) return false;
        } else if (isFounder) {
          if (asString(s.grant_id)) return false;
        }
      }

      if (context.targetAgentId && asString(s.target_id) !== context.targetAgentId) return false;
      if (actorId && asString(s.requester_id) && asString(s.requester_id) !== actorId) return false;
      return true;
    });

    candidates.sort((aEntry, bEntry) => {
      const a = aEntry.record;
      const b = bEntry.record;
      const aOpen = asBool(a.open_requested) ? 1 : 0;
      const bOpen = asBool(b.open_requested) ? 1 : 0;
      if (aOpen !== bOpen) return bOpen - aOpen;
      const aCreated = asNumber(a.created_at) ?? 0;
      const bCreated = asNumber(b.created_at) ?? 0;
      if (aCreated !== bCreated) return bCreated - aCreated;
      const aRev = asNumber(a.revision) ?? 0;
      const bRev = asNumber(b.revision) ?? 0;
      if (aRev !== bRev) return bRev - aRev;
      return (asString(a.id) ?? "").localeCompare(asString(b.id) ?? "");
    });

    pickedSession = candidates[0] ?? null;
  }

  const session = pickedSession?.record ?? null;
  const resolvedSessionId = asString(session?.id) ?? targetSessionId;
  const currentLeaseId = asString(session?.input_lease_id) || undefined;

  let pickedLease: TimestampedSession | null = null;
  let resolvedLeaseId = currentLeaseId;

  if (currentLeaseId) {
    const fromDirect =
      directLease && asString(directLease.id) === currentLeaseId
        ? { record: directLease, observedAtMs: directLeaseObservedAtMs }
        : null;
    const fromList = byId.get(currentLeaseId) ?? null;
    pickedLease = pickFresherTimestamped(fromDirect, fromList);
  } else if (resolvedSessionId) {
    const linked = Array.from(byId.values()).find(
      ({ record: s }) =>
        asString(s.purpose) === "sharing-input" &&
        asString(s.parent_session_id) === resolvedSessionId &&
        !TERMINAL_SESSION_STATES.has(asString(s.state) ?? ""),
    );
    if (linked) {
      resolvedLeaseId = asString(linked.record.id);
      const fromDirect =
        directLease && asString(directLease.id) === resolvedLeaseId
          ? { record: directLease, observedAtMs: directLeaseObservedAtMs }
          : null;
      pickedLease = pickFresherTimestamped(fromDirect, linked);
    } else if (
      trackedLeaseId &&
      directLease &&
      asString(directLease.id) === trackedLeaseId &&
      asString(directLease.purpose) === "sharing-input" &&
      asString(directLease.parent_session_id) === resolvedSessionId
    ) {
      resolvedLeaseId = trackedLeaseId;
      pickedLease = { record: directLease, observedAtMs: directLeaseObservedAtMs };
    }
  }

  return {
    session,
    sessionId: resolvedSessionId,
    sessionObservedAtMs: pickedSession?.observedAtMs,
    lease: pickedLease?.record ?? null,
    leaseId: resolvedLeaseId,
    leaseObservedAtMs: pickedLease?.observedAtMs,
  };
}

function hasActiveAuthenticationVncOnTarget(
  allSessions: JSONObject[],
  targetAgentId: string | undefined,
  screenId: string | undefined,
  nowMs: number,
): boolean {
  if (!targetAgentId) return false;
  return allSessions.some((s) => {
    if (asString(s.purpose) !== "authentication") return false;
    if (asString(s.mode) !== "vnc") return false;
    if (asString(s.target_id) !== targetAgentId) return false;
    if (!LIVE_SESSION_STATES.has(asString(s.state) ?? "")) return false;
    if (isSessionRecordExpired(s, nowMs)) return false;
    const authScreenId = asString(s.screen_id);
    if (screenId && authScreenId && authScreenId !== screenId) return false;
    return true;
  });
}

function leaseMatchesParentSession(
  lease: JSONObject | null,
  session: JSONObject,
  expectedLeaseId: string,
): boolean {
  if (!lease || !expectedLeaseId) return false;
  if (asString(lease.id) !== expectedLeaseId) return false;
  if (asString(lease.purpose) !== "sharing-input") return false;
  const sessionId = asString(session.id) ?? "";
  if (!sessionId || asString(lease.parent_session_id) !== sessionId) return false;

  const sessionTarget = asString(session.target_id);
  const leaseTarget = asString(lease.target_id);
  if (sessionTarget && leaseTarget && sessionTarget !== leaseTarget) return false;

  const sessionRequester = asString(session.requester_id);
  const leaseRequester = asString(lease.requester_id);
  if (sessionRequester && leaseRequester && sessionRequester !== leaseRequester) return false;

  const sessionSelRev = asNumber(session.selection_revision) ?? 0;
  const leaseSelRev = asNumber(lease.selection_revision) ?? 0;
  if (sessionSelRev > 0 && leaseSelRev > 0 && sessionSelRev !== leaseSelRev) return false;

  return true;
}

export function deriveVncInputState(input: DeriveVncInputStateInput): VncInputDerivedState {
  const {
    request,
    actor,
    connected,
    preview,
    connectionState,
    exitedCode,
    session,
    sessionObservedAtMs,
    sessionError,
    lease,
    leaseObservedAtMs,
    leaseError,
    sharing,
    allSessions = [],
    actionPending = null,
    lastRejection = null,
    nowMs = Date.now(),
  } = input;

  const context = parseVncRequestContext(request);
  if (!context.isVnc) {
    return {
      controlGranted: false,
      viewOnly: true,
      offerInputControl: false,
      phase: "not_applicable",
      badgeText: "",
      statusDetail: "",
      action: null,
      viewerActive: false,
      expired: false,
      protectedView: false,
      delegateView: false,
    };
  }

  const sessionId = asString(session?.id) ?? context.sessionId;
  const sessionState = asString(session?.state) ?? "";
  const sessionPurpose = asString(session?.purpose) ?? context.sessionPurpose;
  const sessionTargetId = asString(session?.target_id) ?? context.targetAgentId;
  const sessionScreenId = asString(session?.screen_id) ?? asString(sharing?.screen_id);
  const sessionExpired = isSessionRecordExpired(session, nowMs, sessionObservedAtMs);
  const sessionTerminal = sessionExpired || TERMINAL_SESSION_STATES.has(sessionState);
  const transportLive =
    connected && !preview && connectionState !== "disconnected" && connectionState !== "exited";
  const viewerActive = transportLive && !sessionTerminal;

  const isFounderActor = actor?.founder === true;
  const sharingProtected = asBool(sharing?.protected) === true;
  const activeAuthOnScreen = hasActiveAuthenticationVncOnTarget(
    allSessions,
    sessionTargetId,
    sessionScreenId,
    nowMs,
  );
  const protectedView =
    context.explicitProtected ||
    sessionPurpose === "authentication" ||
    sessionPurpose === "terminal" ||
    sharingProtected ||
    activeAuthOnScreen;

  const sessionHasGrant = Boolean(context.grantId || asString(session?.grant_id));
  const delegateView =
    Boolean(connected && actor && !isFounderActor) ||
    ((context.commandKind === "sharing" || sessionPurpose === "sharing") && sessionHasGrant);

  // Protected credential views and assistance sessions NEVER offer sharing input handoffs.
  if (protectedView) {
    const isAssistance =
      context.commandKind === "assistance" ||
      sessionPurpose === "authentication" ||
      sessionPurpose === "terminal";
    let badgeText = "Protected credential view";
    let statusDetail = isAssistance
      ? "Protected credential assistance session. Assistance grants are separate from sharing input leases; sharing input controls are not offered here."
      : "Protected credential screen. Sharing input controls are not offered on protected credential views.";

    if (connected && actor && !isFounderActor) {
      statusDetail =
        "Protected credential views are human Founder-only. Sharing input controls are not offered.";
    } else if (!transportLive && (connectionState === "disconnected" || connectionState === "exited")) {
      badgeText = "Protected credential view · Disconnected";
      statusDetail = "Protected credential viewer is disconnected.";
    } else if (sessionExpired) {
      badgeText = "Protected credential view · Expired";
      statusDetail = "Protected credential session expired.";
    }

    return {
      controlGranted: false,
      viewOnly: true,
      offerInputControl: false,
      phase: "protected_view",
      badgeText,
      statusDetail,
      action: null,
      sessionId,
      viewerActive,
      expired: sessionExpired,
      protectedView: true,
      delegateView,
    };
  }

  // Delegates NEVER get offered input controls, regardless of any active sharing approval or assistance grant.
  if (delegateView) {
    let badgeText = "View-only (delegate)";
    let statusDetail = "Delegates have view-only screen access. Only Founder can request input.";
    if (connectionState === "disconnected" || connectionState === "exited") {
      badgeText = "Disconnected · View-only (delegate)";
      statusDetail = "Viewer disconnected. Delegates have view-only access and cannot request input.";
    } else if (sessionExpired) {
      badgeText = "Expired · View-only (delegate)";
      statusDetail = "Delegate sharing session expired. Request a new Founder approval to view again.";
    } else if (sessionTerminal && sessionState) {
      badgeText = `${sessionState[0].toUpperCase()}${sessionState.slice(1)} · View-only (delegate)`;
      statusDetail = `Delegate sharing session is ${sessionState}.`;
    }

    return {
      controlGranted: false,
      viewOnly: true,
      offerInputControl: false,
      phase: "delegate_view_only",
      badgeText,
      statusDetail,
      action: null,
      sessionId,
      viewerActive,
      expired: sessionExpired,
      protectedView: false,
      delegateView: true,
    };
  }

  // Below here: Founder unified sharing VNC view (non-protected).
  const disabledRequest = (
    phase: VncInputPhase,
    badgeText: string,
    statusDetail: string,
    disabledReason: string,
    opts?: { viewerActive?: boolean; expired?: boolean; leaseId?: string },
  ): VncInputDerivedState => ({
    controlGranted: false,
    viewOnly: true,
    offerInputControl: true,
    phase,
    badgeText,
    statusDetail,
    action: {
      kind: "request",
      label: "Request input",
      enabled: false,
      disabledReason,
    },
    sessionId,
    leaseId: opts?.leaseId,
    viewerActive: opts?.viewerActive ?? false,
    expired: opts?.expired ?? false,
    protectedView: false,
    delegateView: false,
  });

  if (!connected) {
    return disabledRequest(
      "disconnected",
      "Disconnected · View-only",
      "Disconnected from Foundation. Input control is inactive.",
      "Connect to Foundation before requesting VNC input.",
    );
  }

  if (preview) {
    return disabledRequest(
      "unavailable",
      "Preview · View-only",
      "Preview mode simulates local data only and cannot perform native target input acknowledgement.",
      "Preview mode does not connect to a live target for native input acknowledgement.",
    );
  }

  if (actor && !actor.active) {
    return disabledRequest(
      "unavailable",
      "View-only · Unavailable",
      "The connected agent account is inactive.",
      "The current agent account is not active.",
    );
  }

  if (connectionState === "exited") {
    const exitNote =
      exitedCode !== undefined && exitedCode !== null ? ` (exit code ${exitedCode})` : "";
    return disabledRequest(
      "disconnected",
      "Disconnected · View-only",
      `VNC viewer session ended${exitNote}. Input control is inactive.`,
      `VNC viewer session ended${exitNote}; open a new session to request input.`,
    );
  }

  if (connectionState === "disconnected") {
    return disabledRequest(
      "disconnected",
      "Disconnected · View-only",
      "Viewer connection lost. Input control is inactive; reconnect to resume viewing.",
      "VNC viewer is disconnected; reconnect before requesting input.",
    );
  }

  if (connectionState === "connecting") {
    return disabledRequest(
      "unavailable",
      "Connecting · View-only",
      "Connecting to the loopback VNC viewer. Input stays disabled until the session is active.",
      "Waiting for the VNC viewer connection to establish.",
      { viewerActive: true },
    );
  }

  if (!session) {
    const reason = sessionError
      ? `Cannot inspect sharing session: ${sessionError}`
      : "Waiting for an active VNC sharing session before requesting input.";
    return disabledRequest(
      "unavailable",
      "View-only · Session pending",
      "No active unified sharing session is bound yet. Input remains unavailable until session state is loaded.",
      reason,
      { viewerActive: true },
    );
  }

  if (sessionExpired) {
    return disabledRequest(
      "expired",
      "Expired · View-only",
      "Sharing session expired; input control has been cleared.",
      "Sharing session expired; open a fresh session to request input.",
      { expired: true },
    );
  }

  if (sessionState === "denied") {
    return disabledRequest(
      "denied",
      "Session denied · View-only",
      "Sharing session was denied by the target. Input control is not granted.",
      "Sharing session was denied by the target.",
    );
  }

  if (sessionState === "closed" || sessionState === "revoked" || sessionState === "failed") {
    const label =
      sessionState === "revoked"
        ? "Revoked · View-only"
        : sessionState === "failed"
          ? "Failed · View-only"
          : "Closed · View-only";
    return disabledRequest(
      "disconnected",
      label,
      `Sharing session is ${sessionState}. Input control is inactive.`,
      `Sharing session is ${sessionState}; open a new session to request input.`,
    );
  }

  if (asString(session.mode) !== "vnc") {
    return disabledRequest(
      "unavailable",
      "View-only · Unavailable",
      "Bound session is not a VNC screen session.",
      "Bound session is not a VNC screen session.",
    );
  }

  if (sessionState === "requested") {
    return disabledRequest(
      "unavailable",
      "View-only · Awaiting consent",
      "Sharing session has not been consented by the target yet.",
      "Waiting for target consent before requesting input.",
      { viewerActive: true },
    );
  }

  if (!LIVE_SESSION_STATES.has(sessionState)) {
    return disabledRequest(
      "unavailable",
      "View-only · Unavailable",
      `Sharing session is not ready (${sessionState || "unknown state"}).`,
      "Sharing session is not active.",
      { viewerActive: false },
    );
  }

  if (asBool(session.open_requested) !== true) {
    return disabledRequest(
      "unavailable",
      "View-only · Not opened",
      "Sharing session has not been explicitly opened yet.",
      "Sharing session must be opened before requesting input.",
      { viewerActive: true },
    );
  }

  const sessionRequesterId = asString(session.requester_id);
  if (actor?.id && sessionRequesterId && sessionRequesterId !== actor.id) {
    return disabledRequest(
      "unavailable",
      "View-only · Another requester",
      "This sharing session belongs to another requester.",
      "Only the session requester can control input on this viewer.",
      { viewerActive: true },
    );
  }

  // Evaluate actual request and paired sharing-input lease state.
  const inputRequestedBy = asString(session.input_requested_by) ?? "";
  const sessionInputGranted = asBool(session.input_granted) === true;
  const sessionLeaseId = asString(session.input_lease_id) ?? "";
  const leaseMatchesCurrent = leaseMatchesParentSession(lease, session, sessionLeaseId);
  const leaseState = lease ? asString(lease.state) ?? "" : "";
  const leaseGranted = lease ? asBool(lease.input_granted) === true : false;
  const leaseRequestedBy = lease ? asString(lease.input_requested_by) ?? "" : "";
  const leaseExpired = lease ? isSessionRecordExpired(lease, nowMs, leaseObservedAtMs) : false;
  const trackedLeaseMatchesParent = Boolean(
    lease &&
      asString(lease.purpose) === "sharing-input" &&
      sessionId &&
      asString(lease.parent_session_id) === sessionId,
  );
  const activeLeaseId = sessionLeaseId || (trackedLeaseMatchesParent ? asString(lease?.id) : undefined);

  if (actionPending === "release") {
    return {
      controlGranted: false,
      viewOnly: true,
      offerInputControl: true,
      phase: "view_only",
      badgeText: "Releasing input · View-only",
      statusDetail: "Releasing input lease with Foundation. Viewer is returning to view-only.",
      action: {
        kind: "release",
        label: "Releasing input...",
        enabled: false,
        disabledReason: "Releasing input lease with Foundation.",
      },
      sessionId,
      leaseId: activeLeaseId,
      viewerActive: true,
      expired: false,
      protectedView: false,
      delegateView: false,
    };
  }

  if (actionPending === "request") {
    return {
      controlGranted: false,
      viewOnly: true,
      offerInputControl: true,
      phase: "pending_ack",
      badgeText: "View-only · Requesting input",
      statusDetail:
        "Submitting input request. Viewer remains view-only pending native target acknowledgement.",
      action: {
        kind: "request",
        label: "Requesting input...",
        enabled: false,
        disabledReason: "Input request is being submitted; awaiting native target acknowledgement.",
      },
      sessionId,
      leaseId: activeLeaseId,
      viewerActive: true,
      expired: false,
      protectedView: false,
      delegateView: false,
    };
  }

  // Lease expired clears input immediately, even if parent session snapshot has stale input_granted=true.
  if (leaseMatchesCurrent && leaseExpired) {
    if (inputRequestedBy) {
      return disabledRequest(
        "expired",
        "View-only · Input lease expired",
        "Input lease expired; input control has been cleared.",
        "Input lease expired; wait for server cleanup before requesting input again.",
        { viewerActive: true, expired: true, leaseId: sessionLeaseId },
      );
    }
    return {
      controlGranted: false,
      viewOnly: true,
      offerInputControl: true,
      phase: "expired",
      badgeText: "View-only · Input lease expired",
      statusDetail: "Input lease expired; input control has been cleared.",
      action: { kind: "request", label: "Request input", enabled: true },
      sessionId,
      leaseId: sessionLeaseId,
      viewerActive: true,
      expired: true,
      protectedView: false,
      delegateView: false,
    };
  }

  // Lease denied, failed, revoked, or closed never implies control.
  if (leaseMatchesCurrent && TERMINAL_SESSION_STATES.has(leaseState)) {
    const isDenialOrFailure = leaseState === "denied" || leaseState === "failed";
    const badgeText =
      leaseState === "denied"
        ? "View-only · Input denied"
        : leaseState === "failed"
          ? "View-only · Input failed"
          : "View-only";
    const statusDetail =
      leaseState === "denied"
        ? "Target denied the input handoff. Viewer remains view-only."
        : leaseState === "failed"
          ? "Input handoff failed on the target. Viewer remains view-only."
          : "Input lease ended; viewer is view-only.";
    const phase: VncInputPhase = isDenialOrFailure ? "denied" : "view_only";
    if (inputRequestedBy) {
      return disabledRequest(
        phase,
        badgeText,
        statusDetail,
        `Input handoff is ${leaseState}; wait for server cleanup before requesting input again.`,
        { viewerActive: true, leaseId: sessionLeaseId },
      );
    }
    return {
      controlGranted: false,
      viewOnly: true,
      offerInputControl: true,
      phase,
      badgeText,
      statusDetail,
      action: { kind: "request", label: "Request input", enabled: true },
      sessionId,
      leaseId: sessionLeaseId,
      viewerActive: true,
      expired: false,
      protectedView: false,
      delegateView: false,
    };
  }

  // Granted ONLY when both the sharing session and its exact paired sharing-input lease prove native acknowledgement.
  if (
    inputRequestedBy &&
    sessionInputGranted &&
    sessionLeaseId &&
    leaseMatchesCurrent &&
    leaseState === "active" &&
    leaseGranted &&
    leaseRequestedBy === inputRequestedBy &&
    !leaseExpired
  ) {
    return {
      controlGranted: true,
      viewOnly: false,
      offerInputControl: true,
      phase: "granted",
      badgeText: "Input granted",
      statusDetail: `Native target acknowledged input lease ${sessionLeaseId}. Control remains active until released or expired.`,
      action: { kind: "release", label: "Release input", enabled: true },
      sessionId,
      leaseId: sessionLeaseId,
      viewerActive: true,
      expired: false,
      protectedView: false,
      delegateView: false,
    };
  }

  // Founder requested input (or partial unverified grant): stay strictly view-only pending native target acknowledgement.
  if (inputRequestedBy) {
    let statusDetail: string;
    if (sessionInputGranted && !sessionLeaseId) {
      statusDetail =
        "Input lease reference is missing; viewer remains view-only until a native input lease is verified.";
    } else if (sessionInputGranted && !leaseMatchesCurrent) {
      statusDetail = leaseError
        ? `Unable to verify native input lease (${sessionLeaseId}): ${leaseError}. Viewer remains view-only.`
        : `Verifying native input lease acknowledgement (${sessionLeaseId}); viewer remains view-only.`;
    } else if (sessionInputGranted) {
      statusDetail = `Waiting for active native lease confirmation (${sessionLeaseId}); viewer remains view-only.`;
    } else {
      statusDetail = sessionLeaseId
        ? `Input requested (${sessionLeaseId}). Viewer stays view-only pending native target acknowledgement.`
        : "Input requested. Viewer stays view-only pending native target acknowledgement.";
    }

    return {
      controlGranted: false,
      viewOnly: true,
      offerInputControl: true,
      phase: "pending_ack",
      badgeText: "View-only · Pending acknowledgement",
      statusDetail,
      action: { kind: "cancel", label: "Cancel input request", enabled: true },
      sessionId,
      leaseId: sessionLeaseId || undefined,
      viewerActive: true,
      expired: false,
      protectedView: false,
      delegateView: false,
    };
  }

  // Post-release cleanup still active on the target (fdn rejects request-input until previous lease closes).
  if (
    !inputRequestedBy &&
    !sessionInputGranted &&
    leaseMatchesCurrent &&
    LIVE_SESSION_STATES.has(leaseState) &&
    !leaseExpired
  ) {
    return disabledRequest(
      "unavailable",
      "View-only · Finishing cleanup",
      "Input has been released; waiting for previous input lease cleanup to finish on the target.",
      "Previous input lease cleanup must finish before requesting input again.",
      { viewerActive: true, leaseId: sessionLeaseId },
    );
  }

  // Parent session is back to idle, but surface a recent denial or expiry clearly without implying control.
  if (lastRejection) {
    return {
      controlGranted: false,
      viewOnly: true,
      offerInputControl: true,
      phase: "denied",
      badgeText: "View-only · Input denied",
      statusDetail: `Input request was not granted: ${lastRejection}`,
      action: { kind: "request", label: "Request input", enabled: true },
      sessionId,
      leaseId: activeLeaseId,
      viewerActive: true,
      expired: false,
      protectedView: false,
      delegateView: false,
    };
  }

  if (trackedLeaseMatchesParent && leaseExpired) {
    return {
      controlGranted: false,
      viewOnly: true,
      offerInputControl: true,
      phase: "expired",
      badgeText: "View-only · Input lease expired",
      statusDetail: "Previous input lease expired; input control has been cleared.",
      action: { kind: "request", label: "Request input", enabled: true },
      sessionId,
      leaseId: activeLeaseId,
      viewerActive: true,
      expired: true,
      protectedView: false,
      delegateView: false,
    };
  }

  if (trackedLeaseMatchesParent && (leaseState === "denied" || leaseState === "failed")) {
    return {
      controlGranted: false,
      viewOnly: true,
      offerInputControl: true,
      phase: "denied",
      badgeText: leaseState === "denied" ? "View-only · Input denied" : "View-only · Input failed",
      statusDetail:
        leaseState === "denied"
          ? "Previous input request was denied by the target. Viewer remains view-only."
          : "Previous input handoff failed on the target. Viewer remains view-only.",
      action: { kind: "request", label: "Request input", enabled: true },
      sessionId,
      leaseId: activeLeaseId,
      viewerActive: true,
      expired: false,
      protectedView: false,
      delegateView: false,
    };
  }

  return {
    controlGranted: false,
    viewOnly: true,
    offerInputControl: true,
    phase: "view_only",
    badgeText: "View-only",
    statusDetail:
      "Viewing screen read-only. Request input to ask the target for a native task-safe input lease.",
    action: { kind: "request", label: "Request input", enabled: true },
    sessionId,
    leaseId: activeLeaseId,
    viewerActive: true,
    expired: false,
    protectedView: false,
    delegateView: false,
  };
}
