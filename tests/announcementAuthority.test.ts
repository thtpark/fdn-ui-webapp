import { describe, expect, it } from "vitest";
import type { AgentSnapshot, JSONObject } from "@shared/types";
import {
  canAnnounceGlobal,
  canAnnounceProject,
  GLOBAL_ANNOUNCEMENT_DENIED_MESSAGE,
  getAnnouncementAuthority,
  isActiveProjectDelegate,
  PROJECT_ANNOUNCEMENT_DENIED_MESSAGE,
} from "@shared/announcementAuthority";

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
