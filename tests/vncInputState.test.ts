import { describe, expect, it } from "vitest";
import type { AgentSnapshot, JSONObject, ProtectedTerminalRequest } from "../shared/types";
import {
  createVncOperationId,
  deriveVncInputState,
  isSessionRecordExpired,
  parseVncRequestContext,
  resolveVncSessionAndLease,
} from "../shared/vncInputState";

const FOUNDER: AgentSnapshot = {
  raw: {},
  id: "agent_founder000000000000000000000001",
  name: "Founder",
  mode: "ai",
  revision: 3,
  founder: true,
  active: true,
};

const DELEGATE: AgentSnapshot = {
  raw: {},
  id: "agent_delegate00000000000000000000002",
  name: "Delegate",
  mode: "manual",
  revision: 2,
  founder: false,
  active: true,
};

const TARGET_ID = "agent_worker0000000000000000000000003";
const SESSION_ID = "session_11111111111111111111111111111111";
const LEASE_ID = "handoff_22222222222222222222222222222222";
const GRANT_ID = "assistance_33333333333333333333333333333333";

function makeShareRequest(overrides: Partial<ProtectedTerminalRequest> = {}): ProtectedTerminalRequest {
  return {
    id: "term_req_1",
    title: "Screen Session (noVNC) · Worker",
    mode: "vnc",
    command: ["share", "open", TARGET_ID, "--mode", "vnc"],
    targetAgentId: TARGET_ID,
    sessionId: SESSION_ID,
    sessionPurpose: "sharing",
    ...overrides,
  };
}

function makeSharingSession(overrides: JSONObject = {}): JSONObject {
  return {
    id: SESSION_ID,
    requester_id: FOUNDER.id,
    target_id: TARGET_ID,
    mode: "vnc",
    purpose: "sharing",
    state: "active",
    open_requested: true,
    expires_at: 0,
    revision: 2,
    created_at: 1_800_000_000,
    screen_id: "display-1",
    selection_revision: 1,
    input_requested_by: "",
    input_granted: false,
    input_lease_id: "",
    input_epoch: 0,
    server_observed_at: 1_800_000_010,
    ...overrides,
  };
}

function makeInputLease(overrides: JSONObject = {}): JSONObject {
  return {
    id: LEASE_ID,
    requester_id: FOUNDER.id,
    target_id: TARGET_ID,
    mode: "vnc",
    purpose: "sharing-input",
    parent_session_id: SESSION_ID,
    state: "consented",
    open_requested: true,
    expires_at: 0,
    revision: 1,
    created_at: 1_800_000_015,
    screen_id: "display-1",
    selection_revision: 1,
    input_requested_by: FOUNDER.id,
    input_granted: false,
    server_observed_at: 1_800_000_015,
    ...overrides,
  };
}

describe("VNC input request & lease state machine", () => {
  it("parses command context for share open, delegate grants, and assistance open", () => {
    const founderShare = parseVncRequestContext(
      makeShareRequest({
        targetAgentId: undefined,
        sessionPurpose: undefined,
        command: ["--operation-id", "op_share_01", "share", "open", TARGET_ID, "--mode", "vnc"],
      }),
    );
    expect(founderShare.commandKind).toBe("sharing");
    expect(founderShare.operationId).toBe("op_share_01");
    expect(founderShare.targetAgentId).toBe(TARGET_ID);
    expect(founderShare.sessionPurpose).toBe("sharing");
    expect(founderShare.explicitProtected).toBe(false);

    const delegateShare = parseVncRequestContext(
      makeShareRequest({
        targetAgentId: undefined,
        sessionPurpose: undefined,
        command: ["share", "open", TARGET_ID, "--mode", "vnc", "--grant", GRANT_ID],
      }),
    );
    expect(delegateShare.grantId).toBe(GRANT_ID);

    const assistance = parseVncRequestContext({
      id: "term_req_2",
      title: "Assistance · Worker",
      mode: "vnc",
      command: ["assistance", "open", GRANT_ID, "--ttl", "300"],
    });
    expect(assistance.commandKind).toBe("assistance");
    expect(assistance.grantId).toBe(GRANT_ID);
    expect(assistance.explicitProtected).toBe(true);

    const sessionOpen = parseVncRequestContext({
      id: "term_req_3",
      title: "Screen Session (noVNC) · Worker",
      mode: "vnc",
      command: ["session", "open", SESSION_ID, "--viewer", "browser"],
    });
    expect(sessionOpen.commandKind).toBe("session");
    expect(sessionOpen.sessionId).toBe(SESSION_ID);
    expect(sessionOpen.bindingConflict).toBeUndefined();

    const conflictedSession = parseVncRequestContext({
      id: "term_req_4",
      title: "Screen Session (noVNC) · Worker",
      mode: "vnc",
      command: ["session", "open", "session_other"],
      sessionId: SESSION_ID,
    });
    expect(conflictedSession.bindingConflict).toMatch(/conflicting session/i);

    const conflictedOp = parseVncRequestContext({
      id: "term_req_5",
      title: "Screen Session (noVNC) · Worker",
      mode: "vnc",
      command: ["--operation-id", "op_cmd_other", "share", "open", TARGET_ID, "--mode", "vnc"],
      operationId: "op_prop_1",
    });
    expect(conflictedOp.bindingConflict).toMatch(/conflicting open operation/i);

    const opA = createVncOperationId("ui_share");
    const opB = createVncOperationId("ui_share");
    expect(opA).not.toBe(opB);
    expect(opA).toMatch(/^ui_share_[A-Za-z0-9._-]+$/);
    expect(opA.length).toBeLessThanOrEqual(80);
  });

  it("keeps Founder request view-only pending native target acknowledgement and fails closed on partial proofs", () => {
    const baseSession = makeSharingSession();

    // Idle view-only
    const idle = deriveVncInputState({
      request: makeShareRequest(),
      actor: FOUNDER,
      connected: true,
      preview: false,
      connectionState: "connected",
      session: baseSession,
      lease: null,
      nowMs: 1_800_000_020_000,
    });
    expect(idle.phase).toBe("view_only");
    expect(idle.controlGranted).toBe(false);
    expect(idle.viewOnly).toBe(true);
    expect(idle.offerInputControl).toBe(true);
    expect(idle.action).toEqual({ kind: "request", label: "Request input", enabled: true });

    // In-flight request stays view-only and disabled with reason
    const submitting = deriveVncInputState({
      request: makeShareRequest(),
      actor: FOUNDER,
      connected: true,
      preview: false,
      connectionState: "connected",
      session: baseSession,
      lease: null,
      actionPending: "request",
      nowMs: 1_800_000_020_000,
    });
    expect(submitting.phase).toBe("pending_ack");
    expect(submitting.controlGranted).toBe(false);
    expect(submitting.viewOnly).toBe(true);
    expect(submitting.action?.enabled).toBe(false);
    expect(submitting.action?.disabledReason).toBeTruthy();

    // Server recorded request-input + consented lease, awaiting native target grant-input
    const pendingSession = makeSharingSession({
      revision: 3,
      input_requested_by: FOUNDER.id,
      input_granted: false,
      input_lease_id: LEASE_ID,
    });
    const pendingLease = makeInputLease({ state: "consented", input_granted: false });
    const pending = deriveVncInputState({
      request: makeShareRequest(),
      actor: FOUNDER,
      connected: true,
      preview: false,
      connectionState: "connected",
      session: pendingSession,
      lease: pendingLease,
      nowMs: 1_800_000_020_000,
    });
    expect(pending.phase).toBe("pending_ack");
    expect(pending.controlGranted).toBe(false);
    expect(pending.viewOnly).toBe(true);
    expect(pending.badgeText).toMatch(/view-only/i);
    expect(pending.action).toEqual({ kind: "cancel", label: "Cancel input request", enabled: true });

    // Fail closed if parent claims input_granted=true without a matching active acknowledged lease
    const parentOnlyGrant = deriveVncInputState({
      request: makeShareRequest(),
      actor: FOUNDER,
      connected: true,
      preview: false,
      connectionState: "connected",
      session: makeSharingSession({
        revision: 4,
        input_requested_by: FOUNDER.id,
        input_granted: true,
        input_lease_id: LEASE_ID,
      }),
      lease: pendingLease,
      nowMs: 1_800_000_020_000,
    });
    expect(parentOnlyGrant.controlGranted).toBe(false);
    expect(parentOnlyGrant.viewOnly).toBe(true);
    expect(parentOnlyGrant.phase).toBe("pending_ack");

    // Fail closed if lease is missing/unloaded or has wrong parent_session_id
    const missingLease = deriveVncInputState({
      request: makeShareRequest(),
      actor: FOUNDER,
      connected: true,
      preview: false,
      connectionState: "connected",
      session: makeSharingSession({
        revision: 4,
        input_requested_by: FOUNDER.id,
        input_granted: true,
        input_lease_id: LEASE_ID,
      }),
      lease: null,
      nowMs: 1_800_000_020_000,
    });
    expect(missingLease.controlGranted).toBe(false);
    expect(missingLease.viewOnly).toBe(true);

    const wrongParentLease = deriveVncInputState({
      request: makeShareRequest(),
      actor: FOUNDER,
      connected: true,
      preview: false,
      connectionState: "connected",
      session: makeSharingSession({
        revision: 4,
        input_requested_by: FOUNDER.id,
        input_granted: true,
        input_lease_id: LEASE_ID,
      }),
      lease: makeInputLease({
        parent_session_id: "session_other",
        state: "active",
        input_granted: true,
      }),
      nowMs: 1_800_000_020_000,
    });
    expect(wrongParentLease.controlGranted).toBe(false);
    expect(wrongParentLease.viewOnly).toBe(true);

    // Granted ONLY when both sharing session and paired sharing-input lease prove native acknowledgement
    const granted = deriveVncInputState({
      request: makeShareRequest(),
      actor: FOUNDER,
      connected: true,
      preview: false,
      connectionState: "connected",
      session: makeSharingSession({
        revision: 4,
        input_requested_by: FOUNDER.id,
        input_granted: true,
        input_lease_id: LEASE_ID,
      }),
      lease: makeInputLease({
        revision: 2,
        state: "active",
        input_granted: true,
      }),
      nowMs: 1_800_000_020_000,
    });
    expect(granted.phase).toBe("granted");
    expect(granted.controlGranted).toBe(true);
    expect(granted.viewOnly).toBe(false);
    expect(granted.badgeText).toBe("Input granted");
    expect(granted.action).toEqual({ kind: "release", label: "Release input", enabled: true });
  });

  it("never implies control on denial or disconnect and disables unavailable actions with reasons", () => {
    const grantedSession = makeSharingSession({
      revision: 4,
      input_requested_by: FOUNDER.id,
      input_granted: true,
      input_lease_id: LEASE_ID,
    });
    const grantedLease = makeInputLease({ revision: 2, state: "active", input_granted: true });

    // Server rejection on request-input
    const rejected = deriveVncInputState({
      request: makeShareRequest(),
      actor: FOUNDER,
      connected: true,
      preview: false,
      connectionState: "connected",
      session: makeSharingSession(),
      lease: null,
      lastRejection: "active execution must reach a task-safe checkpoint before input is granted",
      nowMs: 1_800_000_020_000,
    });
    expect(rejected.phase).toBe("denied");
    expect(rejected.controlGranted).toBe(false);
    expect(rejected.viewOnly).toBe(true);
    expect(rejected.statusDetail).toContain("task-safe checkpoint");

    // Target denied the input lease
    const leaseDenied = deriveVncInputState({
      request: makeShareRequest(),
      actor: FOUNDER,
      connected: true,
      preview: false,
      connectionState: "connected",
      session: makeSharingSession({
        input_requested_by: FOUNDER.id,
        input_granted: false,
        input_lease_id: LEASE_ID,
      }),
      lease: makeInputLease({ state: "denied", input_granted: false }),
      nowMs: 1_800_000_020_000,
    });
    expect(leaseDenied.phase).toBe("denied");
    expect(leaseDenied.controlGranted).toBe(false);
    expect(leaseDenied.action?.enabled).toBe(false);
    expect(leaseDenied.action?.disabledReason).toMatch(/denied/i);

    // Session denied
    const sessionDenied = deriveVncInputState({
      request: makeShareRequest(),
      actor: FOUNDER,
      connected: true,
      preview: false,
      connectionState: "connected",
      session: makeSharingSession({ state: "denied" }),
      lease: null,
      nowMs: 1_800_000_020_000,
    });
    expect(sessionDenied.phase).toBe("denied");
    expect(sessionDenied.controlGranted).toBe(false);
    expect(sessionDenied.viewerActive).toBe(false);
    expect(sessionDenied.action?.enabled).toBe(false);
    expect(sessionDenied.action?.disabledReason).toMatch(/denied/i);

    // WebSocket disconnect while granted immediately clears control
    const wsDisconnected = deriveVncInputState({
      request: makeShareRequest(),
      actor: FOUNDER,
      connected: true,
      preview: false,
      connectionState: "disconnected",
      session: grantedSession,
      lease: grantedLease,
      nowMs: 1_800_000_020_000,
    });
    expect(wsDisconnected.phase).toBe("disconnected");
    expect(wsDisconnected.controlGranted).toBe(false);
    expect(wsDisconnected.viewOnly).toBe(true);
    expect(wsDisconnected.viewerActive).toBe(false);
    expect(wsDisconnected.action?.enabled).toBe(false);
    expect(wsDisconnected.action?.disabledReason).toMatch(/disconnected/i);

    // Process exit while granted immediately clears control
    const exited = deriveVncInputState({
      request: makeShareRequest(),
      actor: FOUNDER,
      connected: true,
      preview: false,
      connectionState: "exited",
      exitedCode: 1,
      session: grantedSession,
      lease: grantedLease,
      nowMs: 1_800_000_020_000,
    });
    expect(exited.phase).toBe("disconnected");
    expect(exited.controlGranted).toBe(false);
    expect(exited.viewerActive).toBe(false);
    expect(exited.action?.enabled).toBe(false);
    expect(exited.action?.disabledReason).toContain("exit code 1");

    // Server closed/revoked session while granted clears control
    for (const terminal of ["closed", "revoked", "failed"] as const) {
      const closed = deriveVncInputState({
        request: makeShareRequest(),
        actor: FOUNDER,
        connected: true,
        preview: false,
        connectionState: "connected",
        session: makeSharingSession({ ...grantedSession, state: terminal }),
        lease: grantedLease,
        nowMs: 1_800_000_020_000,
      });
      expect(closed.phase).toBe("disconnected");
      expect(closed.controlGranted).toBe(false);
      expect(closed.viewerActive).toBe(false);
      expect(closed.action?.enabled).toBe(false);
      expect(closed.action?.disabledReason).toContain(terminal);
    }
  });

  it("clears input on release, cleanup wait, and lease or session expiry", () => {
    // Post-release cleanup window disables Request input with a clear reason
    const cleaningUp = deriveVncInputState({
      request: makeShareRequest(),
      actor: FOUNDER,
      connected: true,
      preview: false,
      connectionState: "connected",
      session: makeSharingSession({
        revision: 5,
        input_requested_by: "",
        input_granted: false,
        input_lease_id: LEASE_ID,
      }),
      lease: makeInputLease({ state: "active", input_requested_by: "", input_granted: false }),
      nowMs: 1_800_000_020_000,
    });
    expect(cleaningUp.phase).toBe("unavailable");
    expect(cleaningUp.controlGranted).toBe(false);
    expect(cleaningUp.action?.enabled).toBe(false);
    expect(cleaningUp.action?.disabledReason).toMatch(/cleanup/i);

    // Lease clock expiry clears input even if parent session snapshot still has stale input_granted=true
    const observedAt = 1_800_000_015_000;
    const expiringLease = makeInputLease({
      state: "active",
      input_granted: true,
      server_observed_at: 1_800_000_015,
      expires_at: 1_800_000_025,
    });
    expect(isSessionRecordExpired(expiringLease, observedAt + 5_000, observedAt)).toBe(false);
    expect(isSessionRecordExpired(expiringLease, observedAt + 10_000, observedAt)).toBe(true);

    const leaseExpired = deriveVncInputState({
      request: makeShareRequest(),
      actor: FOUNDER,
      connected: true,
      preview: false,
      connectionState: "connected",
      session: makeSharingSession({
        input_requested_by: FOUNDER.id,
        input_granted: true,
        input_lease_id: LEASE_ID,
      }),
      lease: expiringLease,
      leaseObservedAtMs: observedAt,
      nowMs: observedAt + 11_000,
    });
    expect(leaseExpired.phase).toBe("expired");
    expect(leaseExpired.controlGranted).toBe(false);
    expect(leaseExpired.viewOnly).toBe(true);
    expect(leaseExpired.expired).toBe(true);
    expect(leaseExpired.action?.enabled).toBe(false);
    expect(leaseExpired.action?.disabledReason).toMatch(/expired/i);

    // Session expiry clears input and deactivates viewer
    const sessionExpired = deriveVncInputState({
      request: makeShareRequest(),
      actor: FOUNDER,
      connected: true,
      preview: false,
      connectionState: "connected",
      session: makeSharingSession({
        input_requested_by: FOUNDER.id,
        input_granted: true,
        input_lease_id: LEASE_ID,
        server_observed_at: 1_800_000_010,
        expires_at: 1_800_000_020,
      }),
      sessionObservedAtMs: 1_800_000_010_000,
      lease: makeInputLease({ state: "active", input_granted: true }),
      nowMs: 1_800_000_025_000,
    });
    expect(sessionExpired.phase).toBe("expired");
    expect(sessionExpired.controlGranted).toBe(false);
    expect(sessionExpired.viewerActive).toBe(false);
    expect(sessionExpired.action?.enabled).toBe(false);
    expect(sessionExpired.action?.disabledReason).toMatch(/expired/i);
  });

  it("never offers input for delegates or protected credential views", () => {
    // Non-Founder delegate
    const delegateState = deriveVncInputState({
      request: makeShareRequest({
        command: ["share", "open", TARGET_ID, "--mode", "vnc", "--grant", GRANT_ID],
        grantId: GRANT_ID,
      }),
      actor: DELEGATE,
      connected: true,
      preview: false,
      connectionState: "connected",
      session: makeSharingSession({
        requester_id: DELEGATE.id,
        grant_id: GRANT_ID,
        expires_at: 1_800_003_600,
      }),
      lease: null,
      nowMs: 1_800_000_020_000,
    });
    expect(delegateState.phase).toBe("delegate_view_only");
    expect(delegateState.offerInputControl).toBe(false);
    expect(delegateState.action).toBeNull();
    expect(delegateState.controlGranted).toBe(false);

    // Assistance open (protected credential view) even for Founder
    const assistanceView = deriveVncInputState({
      request: {
        id: "term_assist_1",
        title: "Assistance · Worker",
        mode: "vnc",
        command: ["assistance", "open", GRANT_ID, "--ttl", "300"],
        targetAgentId: TARGET_ID,
        grantId: GRANT_ID,
        sessionPurpose: "authentication",
        protectedView: true,
      },
      actor: FOUNDER,
      connected: true,
      preview: false,
      connectionState: "connected",
      session: makeSharingSession({
        purpose: "authentication",
        grant_id: GRANT_ID,
        input_granted: true,
      }),
      lease: makeInputLease({ state: "active", input_granted: true }),
      nowMs: 1_800_000_020_000,
    });
    expect(assistanceView.phase).toBe("protected_view");
    expect(assistanceView.offerInputControl).toBe(false);
    expect(assistanceView.action).toBeNull();
    expect(assistanceView.controlGranted).toBe(false);

    // Sharing screen marked protected=true on target
    const protectedShare = deriveVncInputState({
      request: makeShareRequest(),
      actor: FOUNDER,
      connected: true,
      preview: false,
      connectionState: "connected",
      session: makeSharingSession(),
      lease: null,
      sharing: { agent_id: TARGET_ID, screen_id: "display-1", protected: true },
      nowMs: 1_800_000_020_000,
    });
    expect(protectedShare.phase).toBe("protected_view");
    expect(protectedShare.offerInputControl).toBe(false);
    expect(protectedShare.action).toBeNull();

    // Active authentication VNC session on same screen protects the sharing view
    const authOverlap = deriveVncInputState({
      request: makeShareRequest(),
      actor: FOUNDER,
      connected: true,
      preview: false,
      connectionState: "connected",
      session: makeSharingSession(),
      lease: null,
      allSessions: [
        makeSharingSession({
          id: "session_auth_99",
          purpose: "authentication",
          state: "active",
          expires_at: 1_800_000_500,
        }),
      ],
      nowMs: 1_800_000_020_000,
    });
    expect(authOverlap.phase).toBe("protected_view");
    expect(authOverlap.offerInputControl).toBe(false);
    expect(authOverlap.action).toBeNull();
  });

  it("disables unavailable Founder actions with clear reasons and resolves freshest session/lease records", () => {
    const previewState = deriveVncInputState({
      request: makeShareRequest(),
      actor: FOUNDER,
      connected: true,
      preview: true,
      connectionState: "connected",
      session: makeSharingSession(),
      lease: null,
    });
    expect(previewState.offerInputControl).toBe(true);
    expect(previewState.action?.enabled).toBe(false);
    expect(previewState.action?.disabledReason).toMatch(/preview/i);

    const notOpenState = deriveVncInputState({
      request: makeShareRequest(),
      actor: FOUNDER,
      connected: true,
      preview: false,
      connectionState: "connected",
      session: makeSharingSession({ open_requested: false }),
      lease: null,
    });
    expect(notOpenState.action?.enabled).toBe(false);
    expect(notOpenState.action?.disabledReason).toMatch(/opened/i);

    const context = parseVncRequestContext(makeShareRequest());
    const resolved = resolveVncSessionAndLease({
      context,
      actorId: FOUNDER.id,
      isFounder: true,
      directSession: makeSharingSession({ revision: 3, input_lease_id: LEASE_ID }),
      directSessionObservedAtMs: 2000,
      directLease: makeInputLease({ revision: 2, state: "active", input_granted: true }),
      directLeaseObservedAtMs: 2500,
      sessionsList: [
        makeSharingSession({ revision: 2 }),
        makeInputLease({ revision: 1, state: "consented", input_granted: false }),
      ],
      sessionsListObservedAtMs: 1000,
      sharingSessionsList: [],
    });
    expect(resolved.bindingConfirmed).toBe(true);
    expect(resolved.bindingSource).toBe("explicit_session");
    expect(resolved.sessionId).toBe(SESSION_ID);
    expect(resolved.session?.revision).toBe(3);
    expect(resolved.sessionObservedAtMs).toBe(2000);
    expect(resolved.leaseId).toBe(LEASE_ID);
    expect(resolved.lease?.state).toBe("active");
    expect(resolved.leaseObservedAtMs).toBe(2500);
  });

  it("never binds to an older same-target granted session when open operation or explicit session ID is unconfirmed", () => {
    const OLD_SESSION_ID = "session_old1111111111111111111111111111";
    const OLD_LEASE_ID = "handoff_old2222222222222222222222222222";
    const NEW_SESSION_ID = "session_new3333333333333333333333333333";

    const olderGrantedSession = makeSharingSession({
      id: OLD_SESSION_ID,
      revision: 9,
      input_requested_by: FOUNDER.id,
      input_granted: true,
      input_lease_id: OLD_LEASE_ID,
    });
    const olderGrantedLease = makeInputLease({
      id: OLD_LEASE_ID,
      parent_session_id: OLD_SESSION_ID,
      revision: 4,
      state: "active",
      input_granted: true,
    });
    const newUngrantedSession = makeSharingSession({
      id: NEW_SESSION_ID,
      revision: 2,
      input_requested_by: "",
      input_granted: false,
      input_lease_id: "",
    });

    // 1. Open operation pending: must stay unbound and disabled even while older session is granted in lists
    const pendingOpReq = makeShareRequest({
      sessionId: undefined,
      operationId: "ui_share_viewer_2",
    });
    const pendingOpContext = parseVncRequestContext(pendingOpReq);
    const unresolved = resolveVncSessionAndLease({
      context: pendingOpContext,
      actorId: FOUNDER.id,
      isFounder: true,
      operationSession: null,
      directSession: null,
      sessionsList: [olderGrantedSession, olderGrantedLease],
      sharingSessionsList: [olderGrantedSession],
    });
    expect(unresolved.bindingConfirmed).toBe(false);
    expect(unresolved.bindingSource).toBe("unbound");
    expect(unresolved.session).toBeNull();
    expect(unresolved.sessionId).toBeUndefined();
    expect(unresolved.lease).toBeNull();
    expect(unresolved.leaseId).toBeUndefined();

    const pendingDerived = deriveVncInputState({
      request: pendingOpReq,
      actor: FOUNDER,
      connected: true,
      preview: false,
      connectionState: "connected",
      bindingConfirmed: unresolved.bindingConfirmed,
      session: unresolved.session,
      lease: unresolved.lease,
      nowMs: 1_800_000_020_000,
    });
    expect(pendingDerived.controlGranted).toBe(false);
    expect(pendingDerived.viewOnly).toBe(true);
    expect(pendingDerived.phase).toBe("unavailable");
    expect(pendingDerived.action?.kind).toBe("request");
    expect(pendingDerived.action?.enabled).toBe(false);
    expect(pendingDerived.action?.disabledReason).toMatch(/ui_share_viewer_2/i);

    // 2. Open operation resolves to the new ungranted session: must bind strictly to NEW_SESSION_ID with no lease
    const bound = resolveVncSessionAndLease({
      context: pendingOpContext,
      actorId: FOUNDER.id,
      isFounder: true,
      operationSession: newUngrantedSession,
      operationSessionObservedAtMs: 3000,
      sessionsList: [olderGrantedSession, olderGrantedLease, newUngrantedSession],
      sharingSessionsList: [olderGrantedSession, newUngrantedSession],
    });
    expect(bound.bindingConfirmed).toBe(true);
    expect(bound.bindingSource).toBe("operation_status");
    expect(bound.sessionId).toBe(NEW_SESSION_ID);
    expect(bound.session?.id).toBe(NEW_SESSION_ID);
    expect(bound.lease).toBeNull();
    expect(bound.leaseId).toBeUndefined();

    const boundDerived = deriveVncInputState({
      request: pendingOpReq,
      actor: FOUNDER,
      connected: true,
      preview: false,
      connectionState: "connected",
      bindingConfirmed: bound.bindingConfirmed,
      session: bound.session,
      lease: bound.lease,
      nowMs: 1_800_000_020_000,
    });
    expect(boundDerived.phase).toBe("view_only");
    expect(boundDerived.controlGranted).toBe(false);
    expect(boundDerived.viewOnly).toBe(true);
    expect(boundDerived.action).toEqual({ kind: "request", label: "Request input", enabled: true });
    expect(boundDerived.sessionId).toBe(NEW_SESSION_ID);
    expect(boundDerived.leaseId).toBeUndefined();

    // 3. No sessionId and no operationId: must stay unbound and fail closed even if a granted session is passed
    const unkeyedReq = makeShareRequest({ sessionId: undefined, operationId: undefined });
    const unkeyedResolved = resolveVncSessionAndLease({
      context: parseVncRequestContext(unkeyedReq),
      actorId: FOUNDER.id,
      isFounder: true,
      sessionsList: [olderGrantedSession, olderGrantedLease],
      sharingSessionsList: [olderGrantedSession],
    });
    expect(unkeyedResolved.bindingConfirmed).toBe(false);
    expect(unkeyedResolved.session).toBeNull();

    const unkeyedDerived = deriveVncInputState({
      request: unkeyedReq,
      actor: FOUNDER,
      connected: true,
      preview: false,
      connectionState: "connected",
      session: olderGrantedSession,
      lease: olderGrantedLease,
      nowMs: 1_800_000_020_000,
    });
    expect(unkeyedDerived.controlGranted).toBe(false);
    expect(unkeyedDerived.viewOnly).toBe(true);
    expect(unkeyedDerived.action?.enabled).toBe(false);
    expect(unkeyedDerived.action?.disabledReason).toMatch(/explicit session ID or open operation/i);

    // 4. Explicit session ID mismatch fails closed
    const mismatchedDerived = deriveVncInputState({
      request: makeShareRequest({ sessionId: NEW_SESSION_ID }),
      actor: FOUNDER,
      connected: true,
      preview: false,
      connectionState: "connected",
      session: olderGrantedSession,
      lease: olderGrantedLease,
      nowMs: 1_800_000_020_000,
    });
    expect(mismatchedDerived.controlGranted).toBe(false);
    expect(mismatchedDerived.action?.enabled).toBe(false);
    expect(mismatchedDerived.action?.disabledReason).toContain(NEW_SESSION_ID);

    // 5. Operation returning a mismatched target or sharing-input lease is rejected
    const wrongTargetOp = resolveVncSessionAndLease({
      context: pendingOpContext,
      actorId: FOUNDER.id,
      isFounder: true,
      operationSession: makeSharingSession({ id: "session_wrong_target", target_id: "agent_other" }),
      sessionsList: [olderGrantedSession, olderGrantedLease],
      sharingSessionsList: [olderGrantedSession],
    });
    expect(wrongTargetOp.bindingConfirmed).toBe(false);
    expect(wrongTargetOp.bindingMismatch).toMatch(/does not match/i);
    expect(wrongTargetOp.session).toBeNull();

    // 6. Explicit session ID pointing to a sharing-input lease fails closed in both resolver and state machine
    const leaseAsSessionReq = makeShareRequest({
      command: ["session", "open", OLD_LEASE_ID],
      sessionId: OLD_LEASE_ID,
      operationId: undefined,
    });
    const resolvedLeaseAsSession = resolveVncSessionAndLease({
      context: parseVncRequestContext(leaseAsSessionReq),
      actorId: FOUNDER.id,
      isFounder: true,
      directSession: olderGrantedLease,
      sessionsList: [olderGrantedSession, olderGrantedLease],
      sharingSessionsList: [olderGrantedSession],
    });
    expect(resolvedLeaseAsSession.bindingConfirmed).toBe(false);
    expect(resolvedLeaseAsSession.bindingMismatch).toMatch(/sharing-input lease/i);
    expect(resolvedLeaseAsSession.session).toBeNull();

    const derivedLeaseAsSession = deriveVncInputState({
      request: leaseAsSessionReq,
      actor: FOUNDER,
      connected: true,
      preview: false,
      connectionState: "connected",
      session: olderGrantedLease,
      lease: null,
      nowMs: 1_800_000_020_000,
    });
    expect(derivedLeaseAsSession.controlGranted).toBe(false);
    expect(derivedLeaseAsSession.viewOnly).toBe(true);
    expect(derivedLeaseAsSession.phase).toBe("unavailable");
    expect(derivedLeaseAsSession.action?.kind).toBe("request");
    expect(derivedLeaseAsSession.action?.enabled).toBe(false);
    expect(derivedLeaseAsSession.action?.disabledReason).toMatch(/input lease/i);

    // 7. Lease referencing a different screen_id than the bound sharing session never grants control
    const mismatchedScreenDerived = deriveVncInputState({
      request: makeShareRequest({ sessionId: OLD_SESSION_ID }),
      actor: FOUNDER,
      connected: true,
      preview: false,
      connectionState: "connected",
      session: { ...olderGrantedSession, screen_id: "display-1" },
      lease: { ...olderGrantedLease, screen_id: "display-2" },
      nowMs: 1_800_000_020_000,
    });
    expect(mismatchedScreenDerived.controlGranted).toBe(false);
    expect(mismatchedScreenDerived.viewOnly).toBe(true);
    expect(mismatchedScreenDerived.phase).toBe("pending_ack");
  });
});
