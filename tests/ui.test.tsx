import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSnapshot, JSONObject, Mutation, ReadQuery } from "@shared/types";
import { canEditPublication, isPublicationCreator } from "@shared/publicationPolicy";
import { App } from "../src/App";

const IDS = {
  founder: "agent_11111111111111111111111111111111",
  delegate: "agent_22222222222222222222222222222222",
  viewer: "agent_33333333333333333333333333333333",
  projectActive: "project_44444444444444444444444444444444",
  pubProjectEditable: "publication_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  pubProjectLocked: "publication_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  pubCompany: "publication_cccccccccccccccccccccccccccccccc",
  verEditableV1: "publication_version_10000000000000000000000000000001",
  verLockedV1: "publication_version_20000000000000000000000000000001",
  verCompanyV1: "publication_version_30000000000000000000000000000001",
};

interface MockBackendState {
  actor: AgentSnapshot;
  agents: JSONObject[];
  projects: JSONObject[];
  publications: JSONObject[];
  versions: Record<string, JSONObject[]>;
  mutations: Array<{ mutation: Mutation; operationId?: string }>;
  nextSeq: number;
}

function createPublicationBackend(actorId: string, founder: boolean): MockBackendState {
  const now = 1797620000;
  const agents: JSONObject[] = [
    { id: IDS.founder, name: "SimFounder", founder: true, active: true, mode: "manual", revision: 1 },
    { id: IDS.delegate, name: "SimDelegate", founder: false, active: true, mode: "manual", revision: 1 },
    { id: IDS.viewer, name: "SimWorker", founder: false, active: true, mode: "manual", revision: 1 },
  ];
  const actorRaw = agents.find((a) => a.id === actorId) ?? agents[0];
  const actor: AgentSnapshot = {
    raw: actorRaw,
    id: String(actorRaw.id),
    name: String(actorRaw.name),
    mode: "manual",
    revision: 1,
    founder,
    active: true,
  };
  const projects: JSONObject[] = [
    {
      id: IDS.projectActive,
      name: "Foundation MVP",
      description: "Active project",
      owner_id: IDS.founder,
      delegates: [IDS.delegate],
      revision: 1,
      epoch: 1,
      archived: false,
    },
  ];
  const pubProjectEditable: JSONObject = {
    id: IDS.pubProjectEditable,
    version_id: IDS.verEditableV1,
    kind: "diary",
    scope: "project",
    target_id: IDS.projectActive,
    title: "Deploy Diary v1",
    body: "Version 1 project diary body.",
    attachments: [],
    sha256: "sha256_editable_v1",
    created_by: IDS.founder,
    created_at: now - 300,
    updated_by: IDS.founder,
    updated_at: now - 300,
    revision: 1,
    archived: false,
    allow_project_edits: true,
  };
  const pubProjectLocked: JSONObject = {
    id: IDS.pubProjectLocked,
    version_id: IDS.verLockedV1,
    kind: "skill",
    scope: "project",
    target_id: IDS.projectActive,
    title: "Creator-Only Skill",
    body: "Locked project skill body.",
    attachments: [],
    sha256: "sha256_locked_v1",
    created_by: IDS.founder,
    created_at: now - 200,
    updated_by: IDS.founder,
    updated_at: now - 200,
    revision: 1,
    archived: false,
    allow_project_edits: false,
  };
  const pubCompany: JSONObject = {
    id: IDS.pubCompany,
    version_id: IDS.verCompanyV1,
    kind: "idea",
    scope: "company",
    target_id: "",
    title: "Company Roadmap Idea",
    body: "Company-wide publication body.",
    attachments: [],
    sha256: "sha256_company_v1",
    created_by: IDS.founder,
    created_at: now - 100,
    updated_by: IDS.founder,
    updated_at: now - 100,
    revision: 1,
    archived: false,
    allow_project_edits: false,
  };

  return {
    actor,
    agents,
    projects,
    publications: [pubProjectEditable, pubProjectLocked, pubCompany],
    versions: {
      [IDS.pubProjectEditable]: [
        { id: IDS.verEditableV1, publication_id: IDS.pubProjectEditable, publication: { ...pubProjectEditable } },
      ],
      [IDS.pubProjectLocked]: [
        { id: IDS.verLockedV1, publication_id: IDS.pubProjectLocked, publication: { ...pubProjectLocked } },
      ],
      [IDS.pubCompany]: [
        { id: IDS.verCompanyV1, publication_id: IDS.pubCompany, publication: { ...pubCompany } },
      ],
    },
    mutations: [],
    nextSeq: 1,
  };
}

function advancePublicationOnServer(
  state: MockBackendState,
  pubId: string,
  updates: { title?: string; body?: string; archived?: boolean; updatedBy?: string },
): JSONObject {
  const idx = state.publications.findIndex((p) => p.id === pubId);
  if (idx === -1) throw new Error(`Missing pub ${pubId}`);
  const prev = state.publications[idx];
  const nextRev = Number(prev.revision) + 1;
  const verId = `publication_version_9999000000000000000000000000000${state.nextSeq++}`;
  const nextPub: JSONObject = {
    ...prev,
    version_id: verId,
    title: updates.title ?? prev.title,
    body: updates.body ?? prev.body,
    archived: updates.archived ?? prev.archived,
    revision: nextRev,
    updated_by: updates.updatedBy ?? IDS.delegate,
    updated_at: 1797620500 + state.nextSeq,
    sha256: `sha256_v${nextRev}_${state.nextSeq}`,
  };
  state.publications[idx] = nextPub;
  state.versions[pubId] = [
    { id: verId, publication_id: pubId, publication: { ...nextPub } },
    ...(state.versions[pubId] ?? []),
  ];
  return nextPub;
}

function stubConnectedBackend(state: MockBackendState) {
  const snapshot = {
    connected: true,
    preview: false,
    settings: { executable: "/usr/bin/agent-cli", configuration: "" },
    binding: {
      instance_id: "inst_test",
      agent_id: state.actor.id,
      device_id: "dev_test",
      generation: 1,
    },
    actor: state.actor,
    availableCommands: ["publication", "project", "agent"],
    unresolvedCount: 0,
  };

  const jsonRes = (status: number, body: unknown) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const parsedBody = init?.body ? JSON.parse(String(init.body)) : {};

      if (url === "/api/connection") {
        return jsonRes(200, { ok: true, snapshot });
      }
      if (url === "/api/subscriptions") {
        return jsonRes(200, { ok: true });
      }
      if (url === "/api/proposals") {
        return jsonRes(200, { ok: true, items: [] });
      }
      if (url === "/api/saved-filters" || url === "/api/chat/conversations") {
        return jsonRes(200, { ok: true, items: [] });
      }
      if (url === "/api/chat/providers") {
        return jsonRes(200, { ok: true, providers: [] });
      }
      if (url.startsWith("/api/drafts")) {
        return jsonRes(200, { ok: true, draft: null });
      }
      if (url === "/api/query") {
        const q = parsedBody as ReadQuery;
        switch (q.kind) {
          case "agents":
            return jsonRes(200, { ok: true, response: { data: { items: state.agents }, warnings: [] } });
          case "projects":
            return jsonRes(200, { ok: true, response: { data: { items: state.projects }, warnings: [] } });
          case "publications": {
            let items = state.publications.filter((p) => (q.archived ? true : p.archived !== true));
            if (q.publication_kind) items = items.filter((p) => p.kind === q.publication_kind);
            return jsonRes(200, { ok: true, response: { data: { items }, warnings: [] } });
          }
          case "publication": {
            const found = state.publications.find((p) => p.id === q.id);
            if (!found) {
              return jsonRes(404, { ok: false, error: { code: "not-found", message: "Publication not found" } });
            }
            return jsonRes(200, { ok: true, response: { data: found, warnings: [] } });
          }
          case "publicationVersions": {
            const list = state.versions[q.id ?? ""] ?? [];
            return jsonRes(200, { ok: true, response: { data: { items: list }, warnings: [] } });
          }
          default:
            return jsonRes(200, { ok: true, response: { data: { items: [] }, warnings: [] } });
        }
      }
      if (url === "/api/mutate") {
        const req = parsedBody as { mutation: Mutation; operationId?: string };
        state.mutations.push(req);
        if (req.mutation.kind === "publicationChange") {
          const pubId = req.mutation.target ?? "";
          const idx = state.publications.findIndex((p) => p.id === pubId);
          if (idx === -1) {
            return jsonRes(400, { ok: false, error: { code: "not-found", message: "Publication not found" } });
          }
          const prev = state.publications[idx];
          if (!canEditPublication(state.actor.id, prev, state.projects)) {
            return jsonRes(400, {
              ok: false,
              error: {
                code: "permission-denied",
                message:
                  "only the creator or an explicitly permitted current delegate of this publication's project may edit or archive it",
              },
            });
          }
          if (req.mutation.revision !== Number(prev.revision)) {
            return jsonRes(400, {
              ok: false,
              error: {
                code: "conflict",
                message: "revision changed; read current state before deciding again",
              },
            });
          }
          const body = req.mutation.body ?? {};
          if (!String(body.reason ?? "").trim()) {
            return jsonRes(400, {
              ok: false,
              error: { code: "invalid", message: "publication change reason is required" },
            });
          }
          if (body.allow_project_edits !== undefined && !isPublicationCreator(state.actor.id, prev)) {
            return jsonRes(400, {
              ok: false,
              error: {
                code: "permission-denied",
                message: "only the creator may change delegated editing permission",
              },
            });
          }
          const nextRev = Number(prev.revision) + 1;
          const verId = `publication_version_8888000000000000000000000000000${state.nextSeq++}`;
          const nextPub: JSONObject = {
            ...prev,
            version_id: verId,
            title: body.title !== undefined ? String(body.title) : prev.title,
            body: body.body !== undefined ? String(body.body) : prev.body,
            archived: body.archived !== undefined ? Boolean(body.archived) : prev.archived,
            allow_project_edits:
              body.allow_project_edits !== undefined
                ? Boolean(body.allow_project_edits)
                : prev.allow_project_edits,
            revision: nextRev,
            updated_by: state.actor.id,
            updated_at: 1797621000 + state.nextSeq,
            sha256: `sha256_mut_${nextRev}_${state.nextSeq}`,
          };
          state.publications[idx] = nextPub;
          state.versions[pubId] = [
            { id: verId, publication_id: pubId, publication: { ...nextPub } },
            ...(state.versions[pubId] ?? []),
          ];
          return jsonRes(200, {
            ok: true,
            response: { data: nextPub, operation_id: "ui_op_1", warnings: [] },
            proposal: { id: "ui_op_1", state: "accepted", result: nextPub },
            snapshot,
          });
        }
        return jsonRes(200, {
          ok: true,
          response: { data: {}, warnings: [] },
          proposal: { id: "ui_op_default", state: "accepted" },
          snapshot,
        });
      }
      return jsonRes(200, { ok: true });
    }),
  );

  vi.stubGlobal(
    "WebSocket",
    class {
      close() {}
    },
  );
}

async function openPublicationsView() {
  render(<App />);
  await waitFor(() => {
    expect(screen.getByTestId("sidebar-library")).toBeInTheDocument();
  });
  fireEvent.click(screen.getByTestId("sidebar-library"));
  const pubNavBtn = await screen.findByRole("button", { name: /Publications/i });
  fireEvent.click(pubNavBtn);
  await screen.findByText("Diaries, skills & ideas");
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Foundation React UI", () => {
  it("renders Connection workspace with localhost-only boundary and Preview Mode button", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          snapshot: {
            connected: false,
            preview: false,
            settings: { executable: "/usr/local/bin/agent-cli", configuration: "" },
            availableCommands: [],
            unresolvedCount: 0,
          },
        }),
      })),
    );
    vi.stubGlobal(
      "WebSocket",
      class {
        close() {}
      },
    );

    render(<App />);

    expect(screen.getByText("Localhost-only security boundary:")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Launch Preview Mode/i })).toBeInTheDocument();
    expect(screen.getByTestId("sidebar-tasks")).toBeInTheDocument();
    expect(screen.getByTestId("sidebar-messages")).toBeInTheDocument();
    expect(screen.getByTestId("sidebar-agents")).toBeInTheDocument();
    expect(screen.getByTestId("sidebar-library")).toBeInTheDocument();
  });

  it("shows creator label and version 1, blocks blank reasons, and updates to version 2 with version 1 intact without reload", async () => {
    const state = createPublicationBackend(IDS.founder, true);
    stubConnectedBackend(state);
    await openPublicationsView();

    const card = await screen.findByTestId(`publication-card-${IDS.pubProjectEditable}`);
    expect(within(card).getByText("Creator: SimFounder")).toBeInTheDocument();
    expect(within(card).getByText("· Rev 1")).toBeInTheDocument();

    const versionsToggle = await within(card).findByRole("button", {
      name: /Immutable versions \(1\)/i,
    });
    fireEvent.click(versionsToggle);
    const v1Block = await within(card).findByTestId(
      `publication-version-${IDS.pubProjectEditable}-v1`,
    );
    expect(within(v1Block).getByText("Version 1")).toBeInTheDocument();
    expect(within(v1Block).getByText("Deploy Diary v1")).toBeInTheDocument();
    expect(within(v1Block).getByText("Version 1 project diary body.")).toBeInTheDocument();

    // Open Edit / archive as creator
    fireEvent.click(within(card).getByRole("button", { name: "Edit / archive" }));
    expect(await screen.findByText("Expected revision: 1")).toBeInTheDocument();
    expect(screen.getByText("Non-secret reason (required)")).toBeInTheDocument();
    expect(
      screen.getByLabelText("Allow current project delegates to edit or archive"),
    ).toBeChecked();

    const titleInput = screen.getByLabelText("Title / Name");
    const bodyInput = screen.getByLabelText("Markdown content");
    const reasonInput = screen.getByLabelText("Non-secret reason (required)");

    fireEvent.change(titleInput, { target: { value: "Deploy Diary v2" } });
    fireEvent.change(bodyInput, { target: { value: "Updated version 2 body." } });

    // Blank reason is blocked client-side with 0 mutation calls
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    expect(await screen.findByText("A clear non-secret reason is required.")).toBeInTheDocument();
    expect(state.mutations).toHaveLength(0);
    expect(titleInput).toHaveValue("Deploy Diary v2");
    expect(bodyInput).toHaveValue("Updated version 2 body.");

    // Whitespace-only reason is also blocked client-side
    fireEvent.change(reasonInput, { target: { value: "   \t  " } });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    expect(screen.getByText("A clear non-secret reason is required.")).toBeInTheDocument();
    expect(state.mutations).toHaveLength(0);

    // Valid reason publishes version 2 and refreshes without reload
    fireEvent.change(reasonInput, { target: { value: "  Add rollout verification notes  " } });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));

    await waitFor(() => {
      expect(screen.queryByText("Expected revision: 1")).not.toBeInTheDocument();
    });
    expect(state.mutations).toHaveLength(1);
    expect(state.mutations[0].mutation).toMatchObject({
      kind: "publicationChange",
      target: IDS.pubProjectEditable,
      revision: 1,
      body: {
        title: "Deploy Diary v2",
        body: "Updated version 2 body.",
        archived: false,
        allow_project_edits: true,
        reason: "Add rollout verification notes",
      },
    });

    // Card and immutable history refreshed live without page reload; version 1 remains intact
    await within(card).findByText("· Rev 2");
    await within(card).findByRole("button", { name: /Immutable versions \(2\)/i });

    const v2Block = await within(card).findByTestId(
      `publication-version-${IDS.pubProjectEditable}-v2`,
    );
    const v1Intact = within(card).getByTestId(
      `publication-version-${IDS.pubProjectEditable}-v1`,
    );
    expect(within(card).getAllByText("Deploy Diary v2").length).toBeGreaterThanOrEqual(2);
    expect(within(card).getAllByText("Updated version 2 body.").length).toBeGreaterThanOrEqual(2);
    expect(within(v2Block).getByText("Version 2")).toBeInTheDocument();
    expect(within(v2Block).getByText("Deploy Diary v2")).toBeInTheDocument();
    expect(within(v2Block).getByText("Updated version 2 body.")).toBeInTheDocument();
    expect(within(v1Intact).getByText("Version 1")).toBeInTheDocument();
    expect(within(v1Intact).getByText("Deploy Diary v1")).toBeInTheDocument();
    expect(within(v1Intact).getByText("Version 1 project diary body.")).toBeInTheDocument();
  });

  it("allows permitted project delegate edits and archive without sending allow_project_edits while hiding controls on denied publications", async () => {
    const state = createPublicationBackend(IDS.delegate, false);
    stubConnectedBackend(state);
    await openPublicationsView();

    const editableCard = await screen.findByTestId(`publication-card-${IDS.pubProjectEditable}`);
    const lockedCard = screen.getByTestId(`publication-card-${IDS.pubProjectLocked}`);
    const companyCard = screen.getByTestId(`publication-card-${IDS.pubCompany}`);

    // Delegate sees Edit / archive ONLY on allow_project_edits project publication
    expect(within(editableCard).getByRole("button", { name: "Edit / archive" })).toBeEnabled();
    expect(within(lockedCard).queryByRole("button", { name: "Edit / archive" })).not.toBeInTheDocument();
    expect(within(companyCard).queryByRole("button", { name: "Edit / archive" })).not.toBeInTheDocument();

    // Delegate edits project publication; creator-only policy checkbox is omitted
    fireEvent.click(within(editableCard).getByRole("button", { name: "Edit / archive" }));
    expect(
      screen.queryByLabelText("Allow current project delegates to edit or archive"),
    ).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Markdown content"), {
      target: { value: "Delegate version 2 update." },
    });
    fireEvent.change(screen.getByLabelText("Non-secret reason (required)"), {
      target: { value: "Delegate doc refinement" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));

    await waitFor(() => {
      expect(within(editableCard).getByText("· Rev 2")).toBeInTheDocument();
    });
    expect(state.mutations[0].mutation.body).not.toHaveProperty("allow_project_edits");
    expect(within(editableCard).getByText("Creator: SimFounder")).toBeInTheDocument();
    expect(within(editableCard).getByText("· Updated by: SimDelegate")).toBeInTheDocument();

    // Delegate archives the publication; active list removes it without reload, Include archived reveals it
    fireEvent.click(within(editableCard).getByRole("button", { name: "Edit / archive" }));
    expect(await screen.findByText("Expected revision: 2")).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("Archive this record"));
    fireEvent.change(screen.getByLabelText("Non-secret reason (required)"), {
      target: { value: "Archive completed rollout diary" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));

    await waitFor(() => {
      expect(screen.queryByTestId(`publication-card-${IDS.pubProjectEditable}`)).not.toBeInTheDocument();
    });

    fireEvent.click(screen.getByLabelText("Include archived"));
    const archivedCard = await screen.findByTestId(`publication-card-${IDS.pubProjectEditable}`);
    expect(within(archivedCard).getByText("archived")).toBeInTheDocument();
    expect(within(archivedCard).getByText("· Rev 3")).toBeInTheDocument();
    await within(archivedCard).findByRole("button", { name: /Immutable versions \(3\)/i });
  });

  it("hides edit and archive controls for a denied viewer while still showing creator and version 1", async () => {
    const state = createPublicationBackend(IDS.viewer, false);
    stubConnectedBackend(state);
    await openPublicationsView();

    const editableCard = await screen.findByTestId(`publication-card-${IDS.pubProjectEditable}`);
    expect(within(editableCard).getByText("Creator: SimFounder")).toBeInTheDocument();
    await within(editableCard).findByRole("button", { name: /Immutable versions \(1\)/i });
    expect(screen.queryByRole("button", { name: "Edit / archive" })).not.toBeInTheDocument();
  });

  it("surfaces stale edit conflicts without overwriting newer server versions and refreshes background state without reload", async () => {
    const state = createPublicationBackend(IDS.founder, true);
    stubConnectedBackend(state);
    await openPublicationsView();

    const card = await screen.findByTestId(`publication-card-${IDS.pubProjectEditable}`);
    fireEvent.click(within(card).getByRole("button", { name: "Edit / archive" }));
    expect(await screen.findByText("Expected revision: 1")).toBeInTheDocument();

    // Concurrent edit advances server to revision 2 before founder publishes
    advancePublicationOnServer(state, IDS.pubProjectEditable, {
      title: "Deploy Diary v2 (Delegate)",
      body: "Concurrent delegate revision 2 body.",
      updatedBy: IDS.delegate,
    });

    fireEvent.change(screen.getByLabelText("Title / Name"), {
      target: { value: "Stale Founder Title" },
    });
    fireEvent.change(screen.getByLabelText("Markdown content"), {
      target: { value: "Stale Founder Body" },
    });
    fireEvent.change(screen.getByLabelText("Non-secret reason (required)"), {
      target: { value: "Founder stale attempt" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));

    // Conflict error appears in modal, modal stays open with draft preserved, server v2 intact, background card refreshes
    const modal = document.querySelector(".modal-panel") as HTMLElement;
    expect(modal).not.toBeNull();
    expect(
      await within(modal).findByText("revision changed; read current state before deciding again"),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("Title / Name")).toHaveValue("Stale Founder Title");
    expect(screen.getByLabelText("Markdown content")).toHaveValue("Stale Founder Body");
    expect(state.publications[0].title).toBe("Deploy Diary v2 (Delegate)");
    expect(state.publications[0].revision).toBe(2);

    await within(card).findByText("· Rev 2");
    expect(within(card).getByText("Deploy Diary v2 (Delegate)")).toBeInTheDocument();
    await within(card).findByRole("button", { name: /Immutable versions \(2\)/i });
  });
});
