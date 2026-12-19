import { describe, expect, it } from "vitest";
import {
  canActorInspectTargetSharingSessions,
  canActorSelectTargetResources,
  classifyInputLeaseStatus,
  computeServerRelativeDeadlineMs,
  describeGrantExpiry,
  describeSessionExpiry,
  extractConfiguredScreens,
  hasConfiguredVncScreen,
  parseTargetSharing,
  partitionTargetSharingRecords,
  resolveFreshestTargetAgent,
} from "../shared/sharing";
import type { AgentSnapshot, JSONObject, ResourceState } from "../shared/types";

const FOUNDER_ID = "agent_11111111111111111111111111111111";
const TARGET_ID = "agent_22222222222222222222222222222222";
const DELEGATE_ID = "agent_33333333333333333333333333333333";
const OTHER_TARGET_ID = "agent_44444444444444444444444444444444";

const FOUNDER_ACTOR: AgentSnapshot = {
  raw: {},
  id: FOUNDER_ID,
  name: "Founder",
  mode: "manual",
  revision: 1,
  founder: true,
  active: true,
};

const TARGET_ACTOR: AgentSnapshot = {
  raw: {},
  id: TARGET_ID,
  name: "WorkerA",
  mode: "ai",
  revision: 1,
  founder: false,
  active: true,
};

const DELEGATE_ACTOR: AgentSnapshot = {
  raw: {},
  id: DELEGATE_ID,
  name: "DelegateB",
  mode: "manual",
  revision: 1,
  founder: false,
  active: true,
};

function okState(value: JSONObject | JSONObject[], loadedAt = 1_700_000_000_000): ResourceState {
  return { loading: false, loadedAt, value, warnings: [] };
}

describe("sharing contract helpers", () => {
  it("detects configured screens strictly from agent.screens and ignores legacy/invalid fields", () => {
    const validTarget: JSONObject = {
      id: TARGET_ID,
      screens: [
        {
          id: "display-0",
          name: "Primary Monitor",
          scope: "screen",
          width: 1920,
          height: 1080,
          primary: true,
          applications: ["Chromium", "Terminal"],
        },
        {
          id: "desktop-all",
          name: "Whole Desktop",
          scope: "desktop",
          width: 3840,
          height: 1080,
          primary: false,
          applications: [],
        },
        // Invalid shapes that must be rejected (e.g. legacy headless field without valid scope/dimensions)
        { id: "bad-no-scope", name: "Legacy", agent_id: TARGET_ID, headless: false },
        { id: "bad-zero-dim", scope: "screen", width: 0, height: 1080 },
        { id: "display-0", name: "Duplicate", scope: "screen", width: 800, height: 600 },
      ],
    };

    const screens = extractConfiguredScreens(validTarget);
    expect(screens).toHaveLength(2);
    expect(screens[0]).toEqual({
      id: "display-0",
      name: "Primary Monitor",
      scope: "screen",
      width: 1920,
      height: 1080,
      primary: true,
      applications: ["Chromium", "Terminal"],
    });
    expect(screens[1].scope).toBe("desktop");
    expect(hasConfiguredVncScreen(screens)).toBe(true);

    // Headless target has empty or missing screens
    expect(hasConfiguredVncScreen(extractConfiguredScreens({ id: OTHER_TARGET_ID, screens: [] }))).toBe(false);
    expect(hasConfiguredVncScreen(extractConfiguredScreens({ id: OTHER_TARGET_ID }))).toBe(false);
  });

  it("prefers freshest target agent snapshot and clears on not-found/permission-denied", () => {
    const olderList = okState(
      { items: [{ id: TARGET_ID, screens: [{ id: "display-0", scope: "screen", width: 1920, height: 1080 }] }] },
      1000,
    );
    const fresherSingle = okState({ id: TARGET_ID, screens: [] }, 2000);
    expect(extractConfiguredScreens(resolveFreshestTargetAgent(TARGET_ID, olderList, fresherSingle))).toEqual([]);

    const deniedSingle: ResourceState = {
      loading: false,
      failure: "not found",
      failureCode: "not-found",
      warnings: [],
    };
    expect(resolveFreshestTargetAgent(TARGET_ID, olderList, deniedSingle)).toBeUndefined();
  });

  it("parses target sharing only when agent_id matches expected target", () => {
    const raw: JSONObject = {
      agent_id: TARGET_ID,
      terminals: [
        { id: "term_shell_1", name: "Main shell", generation: "g1", kind: "shell", can_input: true, protected: false },
        { id: "execution", name: "Execution", generation: "g1", kind: "execution", can_input: true, protected: false },
      ],
      terminal_id: "term_shell_1",
      screen_id: "display-0",
      terminal_backend: "tmux",
      terminal_status: "ready",
      screen_status: "ready",
      protected: false,
      follow_execution: false,
      revision: 3,
      selection_revision: 2,
      updated_at: 1_700_000_100,
      server_observed_at: 1_700_000_200,
    };

    expect(parseTargetSharing(raw, OTHER_TARGET_ID)).toBeNull();

    const parsed = parseTargetSharing(raw, TARGET_ID);
    expect(parsed).not.toBeNull();
    expect(parsed?.terminals).toHaveLength(2);
    expect(parsed?.terminals[0].can_input).toBe(true);
    // Execution output is always view-only
    expect(parsed?.terminals[1].can_input).toBe(false);
    expect(parsed?.revision).toBe(3);
  });

  it("computes permanent Founder expiry and server-anchored timed delegate expiry under clock skew", () => {
    const serverNow = 1_700_000_000;
    const loadedAtMs = 1_700_010_800_000; // Browser clock is 3 hours ahead of server!
    const nowMs = loadedAtMs + 120_000; // 2 minutes elapsed locally since load

    const founderSession = {
      id: "session_founder",
      requester_id: FOUNDER_ID,
      target_id: TARGET_ID,
      project_id: "",
      mode: "tmux",
      purpose: "sharing",
      provider: "",
      reason: "",
      state: "active",
      open_requested: true,
      expires_at: 0,
      revision: 1,
      created_at: serverNow - 300,
      grant_id: "",
      screen_id: "",
      application_id: "",
      desktop_fallback: false,
      terminal_id: "term_shell_1",
      selection_revision: 1,
      input_requested_by: "",
      input_granted: false,
      input_lease_id: "",
      parent_session_id: "",
      input_epoch: 0,
      server_observed_at: serverNow,
    };
    const founderExpiry = describeSessionExpiry(founderSession, loadedAtMs, nowMs);
    expect(founderExpiry.permanent).toBe(true);
    expect(founderExpiry.expired).toBe(false);
    expect(founderExpiry.expiresAtMs).toBeNull();
    expect(founderExpiry.label).toBe("No timed expiry (permanent)");

    const delegateSession = {
      ...founderSession,
      id: "session_delegate",
      requester_id: DELEGATE_ID,
      grant_id: "assistance_share_1",
      expires_at: serverNow + 1800, // 30m after server_observed_at
    };
    const delegateExpiry = describeSessionExpiry(delegateSession, loadedAtMs, nowMs);
    expect(delegateExpiry.permanent).toBe(false);
    expect(delegateExpiry.expired).toBe(false);
    // 1800s - 120s elapsed = 1680s (28m left), unaffected by 3h browser clock skew
    expect(delegateExpiry.remainingSeconds).toBe(1680);
    expect(delegateExpiry.expiresAtMs).toBe(loadedAtMs + 1_800_000);
    expect(delegateExpiry.label).toBe("28m left");
    expect(computeServerRelativeDeadlineMs(serverNow + 20, serverNow, loadedAtMs)).toBe(
      loadedAtMs + 20_000,
    );

    // Once elapsed local time passes 1800s, session expires
    const expiredCheck = describeSessionExpiry(delegateSession, loadedAtMs, loadedAtMs + 1_801_000);
    expect(expiredCheck.expired).toBe(true);
    expect(expiredCheck.label).toBe("Expired");

    // Delegate session with grant_id and expires_at: 0 must NOT be treated as permanent
    const invalidDelegateExpiry = describeSessionExpiry(
      { ...delegateSession, expires_at: 0 },
      loadedAtMs,
      nowMs,
    );
    expect(invalidDelegateExpiry.permanent).toBe(false);
    expect(invalidDelegateExpiry.expired).toBe(true);

    // Grants: authentication grant with expires_at: 0 is "Until revoked"; sharing approval with 0 is expired
    const authGrantExpiry = describeGrantExpiry(
      {
        id: "assistance_auth",
        requester_id: FOUNDER_ID,
        target_id: TARGET_ID,
        project_id: "",
        mode: "tmux",
        purpose: "authentication",
        provider: "copilot",
        active: true,
        revision: 1,
        created_by: FOUNDER_ID,
        created_at: serverNow - 100,
        updated_at: serverNow - 100,
        reason: "",
        screen_id: "",
        application_id: "",
        desktop_fallback: false,
        expires_at: 0,
      },
      serverNow,
    );
    expect(authGrantExpiry.permanent).toBe(true);
    expect(authGrantExpiry.label).toBe("Until revoked (no timed expiry)");
  });

  it("restricts selection and full session inspection to Founder or target agent", () => {
    expect(canActorSelectTargetResources(FOUNDER_ACTOR, TARGET_ID)).toBe(true);
    expect(canActorSelectTargetResources(TARGET_ACTOR, TARGET_ID)).toBe(true);
    expect(canActorSelectTargetResources(DELEGATE_ACTOR, TARGET_ID)).toBe(false);
    expect(canActorSelectTargetResources({ ...FOUNDER_ACTOR, active: false }, TARGET_ID)).toBe(false);

    expect(canActorInspectTargetSharingSessions(FOUNDER_ACTOR, TARGET_ID)).toBe(true);
    expect(canActorInspectTargetSharingSessions(TARGET_ACTOR, TARGET_ID)).toBe(true);
    expect(canActorInspectTargetSharingSessions(DELEGATE_ACTOR, TARGET_ID)).toBe(false);
  });

  it("separates viewers, input leases, sharing approvals, and assistance grants and drops revoked delegate sessions", () => {
    const serverNow = 1_700_000_000;
    const loadedAtMs = 1_700_000_000_000;
    const sharingRaw: JSONObject = {
      agent_id: TARGET_ID,
      terminals: [
        { id: "term_shell_1", name: "Main shell", generation: "g1", kind: "shell", can_input: true, protected: false },
      ],
      terminal_id: "term_shell_1",
      screen_id: "display-0",
      terminal_backend: "tmux",
      terminal_status: "ready",
      screen_status: "ready",
      protected: false,
      follow_execution: false,
      revision: 2,
      selection_revision: 2,
      updated_at: serverNow - 30,
      server_observed_at: serverNow,
    };
    const sharing = parseTargetSharing(sharingRaw, TARGET_ID);

    const founderViewer: JSONObject = {
      id: "session_founder_1",
      requester_id: FOUNDER_ID,
      target_id: TARGET_ID,
      mode: "tmux",
      purpose: "sharing",
      state: "active",
      open_requested: true,
      expires_at: 0,
      grant_id: "",
      terminal_id: "term_shell_1",
      selection_revision: 2,
      revision: 2,
      input_granted: true,
      input_requested_by: FOUNDER_ID,
      input_lease_id: "handoff_1",
      server_observed_at: serverNow,
    };
    const delegateViewer: JSONObject = {
      id: "session_delegate_2",
      requester_id: DELEGATE_ID,
      target_id: TARGET_ID,
      mode: "vnc",
      purpose: "sharing",
      state: "active",
      open_requested: true,
      expires_at: serverNow + 3600,
      grant_id: "assistance_share_1",
      screen_id: "display-0",
      selection_revision: 2,
      revision: 2,
      server_observed_at: serverNow,
    };
    const inputLease: JSONObject = {
      id: "handoff_1",
      requester_id: FOUNDER_ID,
      target_id: TARGET_ID,
      mode: "tmux",
      purpose: "sharing-input",
      state: "active",
      open_requested: true,
      expires_at: 0,
      grant_id: "",
      terminal_id: "term_shell_1",
      parent_session_id: "session_founder_1",
      input_requested_by: FOUNDER_ID,
      input_granted: true,
      revision: 2,
      server_observed_at: serverNow,
    };
    const sharingGrant: JSONObject = {
      id: "assistance_share_1",
      requester_id: DELEGATE_ID,
      target_id: TARGET_ID,
      mode: "both",
      purpose: "sharing",
      active: true,
      revision: 1,
      expires_at: serverNow + 3600,
    };
    const authGrant: JSONObject = {
      id: "assistance_auth_1",
      requester_id: FOUNDER_ID,
      target_id: TARGET_ID,
      mode: "tmux",
      purpose: "authentication",
      provider: "copilot",
      active: true,
      revision: 1,
      expires_at: 0,
    };
    const otherTargetGrant: JSONObject = {
      id: "assistance_other",
      requester_id: FOUNDER_ID,
      target_id: OTHER_TARGET_ID,
      mode: "tmux",
      purpose: "authentication",
      provider: "codex",
      active: true,
      revision: 1,
      expires_at: 0,
    };

    const result = partitionTargetSharingRecords({
      targetAgentId: TARGET_ID,
      actor: FOUNDER_ACTOR,
      sharing,
      sharingState: okState(sharingRaw, loadedAtMs),
      sharingSessionsState: okState({ items: [founderViewer, delegateViewer] }, loadedAtMs),
      sessionsState: okState({ items: [founderViewer, inputLease] }, loadedAtMs),
      grantsState: okState({ items: [sharingGrant, authGrant, otherTargetGrant] }, loadedAtMs),
      nowMs: loadedAtMs,
    });

    expect(result.activeViewers.map((v) => v.session.id)).toEqual([
      "session_founder_1",
      "session_delegate_2",
    ]);
    expect(result.activeViewers[0].expiry.permanent).toBe(true);
    expect(result.activeViewers[1].expiry.label).toBe("1h left");
    expect(result.inputLeases.map((l) => l.session.id)).toEqual(["handoff_1"]);
    expect(result.sharingApprovals.map((g) => g.grant.id)).toEqual(["assistance_share_1"]);
    expect(result.assistanceGrants.map((g) => g.grant.id)).toEqual(["assistance_auth_1"]);
    expect(result.otherTargetGrantCount).toBe(1);
    expect(result.hasActiveInputGrant).toBe(true);

    // Revoking delegate's sharing approval immediately suppresses stale delegate viewer even if share sessions still returned it
    const afterGrantRevoke = partitionTargetSharingRecords({
      targetAgentId: TARGET_ID,
      actor: FOUNDER_ACTOR,
      sharing,
      sharingState: okState(sharingRaw, loadedAtMs),
      sharingSessionsState: okState({ items: [founderViewer, delegateViewer] }, loadedAtMs),
      sessionsState: okState({ items: [founderViewer, inputLease] }, loadedAtMs),
      grantsState: okState({ items: [authGrant, otherTargetGrant] }, loadedAtMs),
      nowMs: loadedAtMs,
    });
    expect(afterGrantRevoke.activeViewers.map((v) => v.session.id)).toEqual(["session_founder_1"]);
    expect(afterGrantRevoke.sharingApprovals).toHaveLength(0);

    // Delegate receiving permission-denied on target sharing clears delegate view immediately
    const delegateDenied = partitionTargetSharingRecords({
      targetAgentId: TARGET_ID,
      actor: DELEGATE_ACTOR,
      sharing: null,
      sharingState: {
        loading: false,
        failure: "sharing view requires Founder, target, or an active approval",
        failureCode: "permission-denied",
        warnings: [],
      },
      sharingSessionsState: { loading: false, warnings: [] },
      sessionsState: okState({ items: [delegateViewer] }, loadedAtMs),
      grantsState: okState({ items: [] }, loadedAtMs),
      nowMs: loadedAtMs,
    });
    expect(delegateDenied.activeViewers).toHaveLength(0);
    expect(delegateDenied.inputLeases).toHaveLength(0);
  });

  it("tracks earliest server-relative nextExpiryAtMs and classifies granted, pending, and released input leases", () => {
    const serverNow = 1_700_000_000;
    const loadedAtMs = 1_797_724_800_000; // Deliberately skewed from serverNow
    const sharingRaw: JSONObject = {
      agent_id: TARGET_ID,
      terminals: [
        { id: "term_shell_1", name: "Main shell", generation: "g1", kind: "shell", can_input: true, protected: false },
      ],
      terminal_id: "term_shell_1",
      screen_id: "",
      revision: 2,
      selection_revision: 2,
      server_observed_at: serverNow,
    };
    const sharing = parseTargetSharing(sharingRaw, TARGET_ID);

    const founderViewer: JSONObject = {
      id: "session_founder_1",
      requester_id: FOUNDER_ID,
      target_id: TARGET_ID,
      mode: "tmux",
      purpose: "sharing",
      state: "active",
      open_requested: true,
      expires_at: 0,
      grant_id: "",
      terminal_id: "term_shell_1",
      selection_revision: 2,
      revision: 3,
      input_requested_by: "",
      input_granted: false,
      input_lease_id: "handoff_released",
      server_observed_at: serverNow,
    };
    const delegateViewer: JSONObject = {
      id: "session_delegate_short",
      requester_id: DELEGATE_ID,
      target_id: TARGET_ID,
      mode: "tmux",
      purpose: "sharing",
      state: "active",
      open_requested: true,
      expires_at: serverNow + 20,
      grant_id: "assistance_share_short",
      terminal_id: "term_shell_1",
      selection_revision: 2,
      revision: 2,
      server_observed_at: serverNow,
    };
    const grantedLease: JSONObject = {
      id: "handoff_granted",
      requester_id: FOUNDER_ID,
      target_id: TARGET_ID,
      mode: "tmux",
      purpose: "sharing-input",
      state: "active",
      open_requested: true,
      expires_at: 0,
      grant_id: "",
      terminal_id: "term_shell_1",
      parent_session_id: "session_founder_1",
      input_requested_by: FOUNDER_ID,
      input_granted: true,
      revision: 2,
      server_observed_at: serverNow,
    };
    const pendingLease: JSONObject = {
      ...grantedLease,
      id: "handoff_pending",
      state: "consented",
      input_requested_by: FOUNDER_ID,
      input_granted: false,
      revision: 1,
    };
    const releasedLease: JSONObject = {
      ...grantedLease,
      id: "handoff_released",
      state: "active",
      input_requested_by: "",
      input_granted: false,
      revision: 3,
    };
    const sharingGrant: JSONObject = {
      id: "assistance_share_short",
      requester_id: DELEGATE_ID,
      target_id: TARGET_ID,
      mode: "tmux",
      purpose: "sharing",
      active: true,
      revision: 1,
      expires_at: serverNow + 45,
    };

    const result = partitionTargetSharingRecords({
      targetAgentId: TARGET_ID,
      actor: FOUNDER_ACTOR,
      sharing,
      sharingState: okState(sharingRaw, loadedAtMs),
      sharingSessionsState: okState({ items: [founderViewer, delegateViewer] }, loadedAtMs),
      sessionsState: okState({ items: [founderViewer, grantedLease, pendingLease, releasedLease] }, loadedAtMs),
      grantsState: okState({ items: [sharingGrant] }, loadedAtMs),
      nowMs: loadedAtMs,
    });

    // Earliest server-relative deadline is the 20s delegate viewer (not the 45s grant)
    expect(result.nextExpiryAtMs).toBe(loadedAtMs + 20_000);

    // Input lease statuses cleanly distinguish granted, pending, and released
    expect(result.inputLeases.map((l) => [l.session.id, l.status])).toEqual([
      ["handoff_granted", "granted"],
      ["handoff_pending", "pending"],
      ["handoff_released", "released"],
    ]);
    expect(classifyInputLeaseStatus(result.inputLeases[0].session)).toBe("granted");
    expect(classifyInputLeaseStatus(result.inputLeases[1].session)).toBe("pending");
    expect(classifyInputLeaseStatus(result.inputLeases[2].session)).toBe("released");

    // Once only released + pending leases remain, hasActiveInputGrant is false
    const withoutGranted = partitionTargetSharingRecords({
      targetAgentId: TARGET_ID,
      actor: FOUNDER_ACTOR,
      sharing,
      sharingState: okState(sharingRaw, loadedAtMs),
      sharingSessionsState: okState({ items: [founderViewer, delegateViewer] }, loadedAtMs),
      sessionsState: okState({ items: [founderViewer, pendingLease, releasedLease] }, loadedAtMs),
      grantsState: okState({ items: [sharingGrant] }, loadedAtMs),
      nowMs: loadedAtMs + 20_000,
    });
    expect(withoutGranted.hasActiveInputGrant).toBe(false);
    // At +20s, the 20s viewer is expired and nextExpiryAtMs advances to the 45s grant
    expect(withoutGranted.activeViewers.map((v) => v.session.id)).toEqual(["session_founder_1"]);
    expect(withoutGranted.nextExpiryAtMs).toBe(loadedAtMs + 45_000);

    // At +45s, no timed items remain so nextExpiryAtMs becomes null while permanent Founder remains
    const afterAllExpired = partitionTargetSharingRecords({
      targetAgentId: TARGET_ID,
      actor: FOUNDER_ACTOR,
      sharing,
      sharingState: okState(sharingRaw, loadedAtMs),
      sharingSessionsState: okState({ items: [founderViewer, delegateViewer] }, loadedAtMs),
      sessionsState: okState({ items: [founderViewer, pendingLease, releasedLease] }, loadedAtMs),
      grantsState: okState({ items: [sharingGrant] }, loadedAtMs),
      nowMs: loadedAtMs + 45_000,
    });
    expect(afterAllExpired.sharingApprovals).toHaveLength(0);
    expect(afterAllExpired.activeViewers.map((v) => v.session.id)).toEqual(["session_founder_1"]);
    expect(afterAllExpired.nextExpiryAtMs).toBeNull();
  });
});
