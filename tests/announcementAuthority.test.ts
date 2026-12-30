import { describe, expect, it } from "vitest";
import type { AgentSnapshot, JSONObject, ResourceState } from "@shared/types";
import { queryKey } from "@shared/commands";
import {
  canAnnounceGlobal,
  canAnnounceProject,
  GLOBAL_ANNOUNCEMENT_DENIED_MESSAGE,
  getAnnouncementAuthority,
  isActiveProjectDelegate,
  PROJECT_ANNOUNCEMENT_DENIED_MESSAGE,
} from "@shared/announcementAuthority";
import {
  compareProjectSnapshots,
  deriveReconciledProjects,
  reconcileProjectResourceSnapshot,
  resolveProjectSnapshotFromStates,
} from "@shared/projectSnapshot";

const FOUNDER_ID = "agent_11111111111111111111111111111111";
const DELEGATE_ID = "agent_22222222222222222222222222222222";
const OBSERVER_ID = "agent_33333333333333333333333333333333";
const VERIFIER_ID = "agent_44444444444444444444444444444444";

function makeActor(overrides: Partial<AgentSnapshot> = {}): AgentSnapshot {
  return {
    raw: {},
    id: FOUNDER_ID,
    name: "Founder",
    mode: "manual",
    revision: 1,
    founder: true,
    active: true,
    ...overrides,
  };
}

const activeDelegatedProject: JSONObject = {
  id: "project_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  name: "Active Delegated",
  owner_id: FOUNDER_ID,
  delegates: [DELEGATE_ID],
  verifiers: [VERIFIER_ID],
  epoch: 2,
  revision: 3,
  archived: false,
};

const activeOtherProject: JSONObject = {
  id: "project_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  name: "Active Other",
  owner_id: DELEGATE_ID,
  delegates: [FOUNDER_ID],
  verifiers: [VERIFIER_ID],
  epoch: 1,
  revision: 1,
  archived: false,
};

const archivedDelegatedProject: JSONObject = {
  id: "project_cccccccccccccccccccccccccccccccc",
  name: "Archived Delegated",
  owner_id: FOUNDER_ID,
  delegates: [DELEGATE_ID, FOUNDER_ID],
  epoch: 4,
  revision: 5,
  archived: true,
};

describe("shared/announcementAuthority (aligned with fdn announcementAuthority)", () => {
  it("allows active Founder on global and active projects, excluding archived projects", () => {
    const founder = makeActor();
    expect(canAnnounceGlobal(founder, [])).toBe(true);
    expect(canAnnounceGlobal(founder, [archivedDelegatedProject])).toBe(true);
    expect(canAnnounceProject(founder, activeDelegatedProject)).toBe(true);
    expect(canAnnounceProject(founder, activeOtherProject)).toBe(true);
    expect(canAnnounceProject(founder, archivedDelegatedProject)).toBe(false);
  });

  it("allows an active-project delegate globally and on that active project only", () => {
    const delegate = makeActor({ id: DELEGATE_ID, name: "Delegate", founder: false });
    const allProjects = [activeDelegatedProject, activeOtherProject, archivedDelegatedProject];

    expect(isActiveProjectDelegate(delegate, activeDelegatedProject)).toBe(true);
    expect(isActiveProjectDelegate(delegate, activeOtherProject)).toBe(false);
    expect(isActiveProjectDelegate(delegate, archivedDelegatedProject)).toBe(false);

    expect(canAnnounceGlobal(delegate, allProjects)).toBe(true);
    expect(canAnnounceProject(delegate, activeDelegatedProject)).toBe(true);
    expect(canAnnounceProject(delegate, activeOtherProject)).toBe(false);
    expect(canAnnounceProject(delegate, archivedDelegatedProject)).toBe(false);
  });

  it("excludes archived-only delegates, revoked delegates, verifiers, and observers", () => {
    const delegate = makeActor({ id: DELEGATE_ID, name: "Delegate", founder: false });
    const verifier = makeActor({ id: VERIFIER_ID, name: "Verifier", founder: false });
    const observer = makeActor({ id: OBSERVER_ID, name: "Observer", founder: false });

    // Only delegated on an archived project -> no global or project authority
    expect(canAnnounceGlobal(delegate, [activeOtherProject, archivedDelegatedProject])).toBe(false);
    expect(canAnnounceProject(delegate, archivedDelegatedProject)).toBe(false);

    // Loss of delegation revokes both project and global access when no other active delegation remains
    const revokedProject: JSONObject = { ...activeDelegatedProject, delegates: [FOUNDER_ID], epoch: 3 };
    expect(canAnnounceProject(delegate, revokedProject)).toBe(false);
    expect(canAnnounceGlobal(delegate, [revokedProject, activeOtherProject, archivedDelegatedProject])).toBe(
      false,
    );

    // Remaining delegation on another active project retains global access for that actor
    const secondActiveProject: JSONObject = { ...activeOtherProject, delegates: [DELEGATE_ID] };
    expect(canAnnounceProject(delegate, revokedProject)).toBe(false);
    expect(canAnnounceProject(delegate, secondActiveProject)).toBe(true);
    expect(canAnnounceGlobal(delegate, [revokedProject, secondActiveProject])).toBe(true);

    // Verification-only reviewers and observers have neither global nor project announcement authority
    const allProjects = [activeDelegatedProject, activeOtherProject, archivedDelegatedProject];
    expect(canAnnounceGlobal(verifier, allProjects)).toBe(false);
    expect(canAnnounceProject(verifier, activeDelegatedProject)).toBe(false);
    expect(canAnnounceGlobal(observer, allProjects)).toBe(false);
    expect(canAnnounceProject(observer, activeDelegatedProject)).toBe(false);
    expect(canAnnounceProject(observer, activeOtherProject)).toBe(false);
  });

  it("denies disconnected, inactive, and banned actors even if founder or delegate", () => {
    const inactiveFounder = makeActor({ active: false });
    const bannedFounder = makeActor({ raw: { banned: true } });
    const inactiveDelegate = makeActor({
      id: DELEGATE_ID,
      name: "Delegate",
      founder: false,
      active: false,
    });
    const bannedDelegate = makeActor({
      id: DELEGATE_ID,
      name: "Delegate",
      founder: false,
      raw: { banned: true },
    });

    for (const actor of [undefined, inactiveFounder, bannedFounder, inactiveDelegate, bannedDelegate]) {
      expect(canAnnounceGlobal(actor, [activeDelegatedProject])).toBe(false);
      expect(canAnnounceProject(actor, activeDelegatedProject)).toBe(false);
    }
  });

  it("distinguishes unloaded projects from known denials in getAnnouncementAuthority", () => {
    const delegate = makeActor({ id: DELEGATE_ID, name: "Delegate", founder: false });
    const observer = makeActor({ id: OBSERVER_ID, name: "Observer", founder: false });

    expect(
      getAnnouncementAuthority(delegate, [], { scope: "global", projectsLoaded: false }),
    ).toEqual({ authorized: false, known: false });

    expect(
      getAnnouncementAuthority(observer, [activeDelegatedProject], {
        scope: "global",
        projectsLoaded: true,
      }),
    ).toEqual({
      authorized: false,
      known: true,
      reason: GLOBAL_ANNOUNCEMENT_DENIED_MESSAGE,
    });

    expect(
      getAnnouncementAuthority(delegate, [activeOtherProject], {
        scope: "project",
        project: activeOtherProject,
        projectId: String(activeOtherProject.id),
        projectsLoaded: true,
      }),
    ).toEqual({
      authorized: false,
      known: true,
      reason: PROJECT_ANNOUNCEMENT_DENIED_MESSAGE,
    });
  });
});

describe("shared/projectSnapshot authoritative reconciliation", () => {
  const projectId = String(activeDelegatedProject.id);
  const rev2Delegated: JSONObject = {
    ...activeDelegatedProject,
    delegates: [DELEGATE_ID],
    revision: 2,
    epoch: 2,
  };
  const rev3Revoked: JSONObject = {
    ...activeDelegatedProject,
    delegates: [FOUNDER_ID],
    revision: 3,
    epoch: 3,
  };

  it("orders project snapshots by authoritative revision and epoch regardless of loadedAt", () => {
    expect(compareProjectSnapshots(rev3Revoked, rev2Delegated)).toBeGreaterThan(0);
    expect(compareProjectSnapshots(rev2Delegated, rev3Revoked)).toBeLessThan(0);
    expect(
      compareProjectSnapshots({ ...rev2Delegated, epoch: 3 }, rev2Delegated),
    ).toBeGreaterThan(0);
    expect(
      compareProjectSnapshots({ ...rev2Delegated, revision: 3 }, rev2Delegated),
    ).toBeGreaterThan(0);
    expect(compareProjectSnapshots(rev2Delegated, { ...rev2Delegated })).toBe(0);

    // Equal loadedAt millisecond tie: rev 3 in list beats cached rev 2 single record
    const listStateSameTs: ResourceState = {
      loading: false,
      loadedAt: 1_798_660_000_000,
      receivedSeq: 2,
      value: { items: [rev3Revoked, activeOtherProject] },
      warnings: [],
    };
    const singleStateSameTs: ResourceState = {
      loading: false,
      loadedAt: 1_798_660_000_000,
      receivedSeq: 1,
      value: rev2Delegated,
      warnings: [],
    };
    expect(
      resolveProjectSnapshotFromStates(projectId, listStateSameTs, singleStateSameTs),
    ).toEqual(rev3Revoked);

    // Later arrival timestamp on stale rev 2 single record still loses to observed rev 3 list
    const delayedStaleSingle: ResourceState = {
      loading: false,
      loadedAt: 1_798_660_005_000,
      receivedSeq: 99,
      value: rev2Delegated,
      warnings: [],
    };
    expect(
      resolveProjectSnapshotFromStates(projectId, listStateSameTs, delayedStaleSingle),
    ).toEqual(rev3Revoked);

    const reconciled = deriveReconciledProjects({
      [queryKey({ kind: "projects" })]: listStateSameTs,
      [queryKey({ kind: "project", id: projectId })]: delayedStaleSingle,
    });
    expect(reconciled.find((p) => p.id === projectId)).toEqual(rev3Revoked);
  });

  it("prevents delayed older single-project and projects-list responses from replacing newer authority", () => {
    const projectsKey = queryKey({ kind: "projects" });
    const singleKey = queryKey({ kind: "project", id: projectId });

    // Seed rev 2 in both list and single cache, with a single-project fetch in flight
    let resources: Record<string, ResourceState> = {
      [projectsKey]: {
        loading: false,
        loadedAt: 1_000,
        receivedSeq: 1,
        value: { items: [rev2Delegated, activeOtherProject] },
        warnings: [],
      },
      [singleKey]: {
        loading: true,
        loadedAt: 1_000,
        receivedSeq: 2,
        value: rev2Delegated,
        warnings: [],
      },
    };

    // Newer rev 3 projects observation arrives while single fetch is still in flight
    resources = reconcileProjectResourceSnapshot(
      resources,
      projectsKey,
      { kind: "projects" },
      {
        loading: false,
        loadedAt: 1_000,
        receivedSeq: 3,
        value: { items: [rev3Revoked, activeOtherProject] },
        warnings: [],
      },
    );
    expect(resources[singleKey]?.value).toEqual(rev3Revoked);
    expect(resources[singleKey]?.loading).toBe(true);

    // Delayed rev 2 single-project response arrives later with a higher loadedAt
    resources = reconcileProjectResourceSnapshot(
      resources,
      singleKey,
      { kind: "project", id: projectId },
      {
        loading: false,
        loadedAt: 6_000,
        receivedSeq: 4,
        value: rev2Delegated,
        warnings: [],
      },
      { preferCurrentOnEqualVersion: true },
    );
    expect(resources[singleKey]?.loading).toBe(false);
    expect(resources[singleKey]?.value).toEqual(rev3Revoked);
    expect(deriveReconciledProjects(resources).find((p) => p.id === projectId)).toEqual(rev3Revoked);

    // Delayed rev 2 projects-list response arriving after rev 3 cannot downgrade either cache
    resources = reconcileProjectResourceSnapshot(
      resources,
      projectsKey,
      { kind: "projects" },
      {
        loading: false,
        loadedAt: 9_000,
        receivedSeq: 5,
        value: { items: [rev2Delegated, activeOtherProject] },
        warnings: [],
      },
    );
    expect(deriveReconciledProjects(resources).find((p) => p.id === projectId)).toEqual(rev3Revoked);
    expect(resources[singleKey]?.value).toEqual(rev3Revoked);
  });
});
