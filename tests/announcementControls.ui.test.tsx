import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectionSnapshot, JSONObject } from "@shared/types";
import { App } from "../src/App";
import { AppProvider } from "../src/state/AppContext";
import { AnnouncementModal } from "../src/components/AnnouncementModal";

const FOUNDER_ID = "agent_11111111111111111111111111111111";
const DELEGATE_ID = "agent_22222222222222222222222222222222";
const OBSERVER_ID = "agent_33333333333333333333333333333333";

const PROJECT_ACTIVE_DELEGATED_ID = "project_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const PROJECT_ACTIVE_OTHER_ID = "project_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const PROJECT_ARCHIVED_DELEGATED_ID = "project_cccccccccccccccccccccccccccccccc";

interface MockResponse {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}

function jsonResponse(body: unknown, status = 200): MockResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

class MockWebSocket {
  public static instances: MockWebSocket[] = [];
  public onopen: (() => void) | null = null;
  public onmessage: ((ev: { data: string }) => void) | null = null;
  public onclose: (() => void) | null = null;

  constructor() {
    MockWebSocket.instances.push(this);
  }

  public emit(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  public close(): void {}
}

function makeSnapshot(actor: {
  id: string;
  name: string;
  founder: boolean;
  mode?: "ai" | "manual";
  active?: boolean;
}): ConnectionSnapshot {
  return {
    connected: true,
    preview: false,
    settings: { executable: "/usr/local/bin/agent-cli", configuration: "" },
    availableCommands: ["announcement"],
    unresolvedCount: 0,
    binding: {
      instance_id: "inst_announcement_ui",
      agent_id: actor.id,
      device_id: `dev_${actor.name.toLowerCase()}`,
      generation: 1,
    },
    actor: {
      raw: {},
      id: actor.id,
      name: actor.name,
      mode: actor.mode ?? "manual",
      revision: 1,
      founder: actor.founder,
      active: actor.active ?? true,
    },
  };
}

function defaultProjects(): JSONObject[] {
  return [
    {
      id: PROJECT_ACTIVE_DELEGATED_ID,
      name: "Active Delegated Project",
      description: "Active project where SimDelegate holds delegation.",
      owner_id: FOUNDER_ID,
      delegates: [DELEGATE_ID],
      epoch: 2,
      revision: 2,
      archived: false,
    },
    {
      id: PROJECT_ACTIVE_OTHER_ID,
      name: "Active Other Project",
      description: "Active project without SimDelegate delegation.",
      owner_id: FOUNDER_ID,
      delegates: [FOUNDER_ID],
      epoch: 1,
      revision: 1,
      archived: false,
    },
    {
      id: PROJECT_ARCHIVED_DELEGATED_ID,
      name: "Archived Delegated Project",
      description: "Archived project listing SimDelegate.",
      owner_id: FOUNDER_ID,
      delegates: [DELEGATE_ID, FOUNDER_ID],
      epoch: 4,
      revision: 5,
      archived: true,
    },
  ];
}

function setupAnnouncementApi(options: {
  snapshot: ConnectionSnapshot;
  projects?: JSONObject[];
  onAudience?: (query: JSONObject) => MockResponse | Promise<MockResponse>;
  onMutate?: (payload: JSONObject) => MockResponse | Promise<MockResponse>;
  onProjectQuery?: (projectId: string) => MockResponse | Promise<MockResponse> | undefined;
  onProjectsQuery?: () => MockResponse | Promise<MockResponse> | undefined;
}) {
  MockWebSocket.instances = [];
  let currentProjects = options.projects ?? defaultProjects();
  const mutateRequests: JSONObject[] = [];
  const audienceQueries: JSONObject[] = [];

  const agents: JSONObject[] = [
    { id: FOUNDER_ID, name: "SimFounder", founder: true, active: true, mode: "manual", revision: 1 },
    { id: DELEGATE_ID, name: "SimDelegate", founder: false, active: true, mode: "manual", revision: 1 },
    { id: OBSERVER_ID, name: "SimObserver", founder: false, active: true, mode: "manual", revision: 1 },
  ];

  const rooms: JSONObject[] = [
    {
      id: "room_11111111111111111111111111111111",
      name: "Active Delegated Project",
      kind: "project",
      project_id: PROJECT_ACTIVE_DELEGATED_ID,
      member_ids: [FOUNDER_ID, DELEGATE_ID, OBSERVER_ID],
      unread_count: 0,
    },
  ];

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as JSONObject) : {};

    if (url === "/api/connection") return jsonResponse({ ok: true, snapshot: options.snapshot });
    if (url === "/api/discover-cli") return jsonResponse({ ok: true, candidates: [], recommended: null });
    if (url === "/api/subscriptions") return jsonResponse({ ok: true });
    if (url === "/api/proposals") return jsonResponse({ ok: true, items: [] });
    if (url === "/api/saved-filters") return jsonResponse({ ok: true, items: [] });
    if (url === "/api/chat/conversations") return jsonResponse({ ok: true, items: [] });
    if (url === "/api/chat/providers") return jsonResponse({ ok: true, providers: [] });
    if (url.startsWith("/api/drafts")) return jsonResponse({ ok: true, draft: null });

    if (url === "/api/query") {
      const kind = String(body.kind ?? "");
      if (kind === "agents") return jsonResponse({ ok: true, response: { data: { items: agents }, warnings: [] } });
      if (kind === "projects") {
        const custom = options.onProjectsQuery?.();
        if (custom) return custom;
        return jsonResponse({ ok: true, response: { data: { items: currentProjects }, warnings: [] } });
      }
      if (kind === "project") {
        const projectId = String(body.id ?? "");
        const custom = options.onProjectQuery?.(projectId);
        if (custom) return custom;
        const found = currentProjects.find((p) => p.id === projectId);
        return jsonResponse({ ok: true, response: { data: found ?? null, warnings: [] } });
      }
      if (kind === "rooms") return jsonResponse({ ok: true, response: { data: { items: rooms }, warnings: [] } });
      if (kind === "room") return jsonResponse({ ok: true, response: { data: rooms[0], warnings: [] } });
      if (kind === "roomMessages") return jsonResponse({ ok: true, response: { data: { items: [] }, warnings: [] } });
      if (kind === "announcementAudience") {
        audienceQueries.push(body);
        if (options.onAudience) return options.onAudience(body);
        const scope = String(body.scope ?? "global");
        const projectId = String(body.project ?? "");
        const actor = options.snapshot.actor!;
        if (scope === "project") {
          const project = currentProjects.find((p) => p.id === projectId);
          const delegates = Array.isArray(project?.delegates) ? project.delegates : [];
          if (!project || project.archived === true || (!actor.founder && !delegates.includes(actor.id))) {
            return jsonResponse(
              {
                ok: false,
                error: {
                  code: "permission-denied",
                  message: "project announcements require current authority for that active project",
                  retryable: false,
                },
              },
              403,
            );
          }
          const recipients = agents
            .filter((a) => a.id !== actor.id)
            .map((a) => ({ agent_id: a.id, name: a.name }));
          return jsonResponse({
            ok: true,
            response: {
              data: {
                actor_id: actor.id,
                scope: "project",
                project_id: projectId,
                project_epoch: project.epoch,
                recipients,
              },
              warnings: [],
            },
          });
        }
        const hasActiveDelegation = currentProjects.some(
          (p) => p.archived !== true && Array.isArray(p.delegates) && p.delegates.includes(actor.id),
        );
        if (!actor.founder && !hasActiveDelegation) {
          return jsonResponse(
            {
              ok: false,
              error: {
                code: "permission-denied",
                message: "global announcements require Founder or a current active-project delegate",
                retryable: false,
              },
            },
            403,
          );
        }
        const recipients = agents
          .filter((a) => a.id !== actor.id)
          .map((a) => ({ agent_id: a.id, name: a.name }));
        return jsonResponse({
          ok: true,
          response: {
            data: {
              actor_id: actor.id,
              scope: "global",
              project_id: "",
              project_epoch: 0,
              recipients,
            },
            warnings: [],
          },
        });
      }
      return jsonResponse({ ok: true, response: { data: { items: [] }, warnings: [] } });
    }

    if (url === "/api/mutate") {
      mutateRequests.push(body);
      if (options.onMutate) return options.onMutate(body);
      return jsonResponse({
        ok: true,
        response: {
          data: {
            id: "announcement_11111111111111111111111111111111",
            deliveries: [{ agent_id: FOUNDER_ID, message_id: "message_11111111111111111111111111111111" }],
          },
          warnings: [],
        },
        proposal: {
          id: "ui_ann_ok",
          state: "accepted",
          result: { id: "announcement_11111111111111111111111111111111" },
        },
        snapshot: options.snapshot,
      });
    }

    return jsonResponse({ ok: true });
  });

  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("WebSocket", MockWebSocket);

  return {
    fetchMock,
    mutateRequests,
    audienceQueries,
    setProjects: (next: JSONObject[]) => {
      currentProjects = next;
    },
    pushProjectsObservation: (next: JSONObject[]) => {
      currentProjects = next;
      MockWebSocket.instances[0]?.emit({
        type: "observation",
        event: {
          type: "snapshot",
          queryKey: JSON.stringify({ kind: "projects" }),
          query: { kind: "projects" },
          response: { data: { items: next }, warnings: [] },
        },
      });
    },
    pushProjectObservation: (project: JSONObject) => {
      const id = String(project.id ?? "");
      currentProjects = currentProjects.map((p) => (p.id === id ? project : p));
      MockWebSocket.instances[0]?.emit({
        type: "observation",
        event: {
          type: "snapshot",
          queryKey: JSON.stringify({ kind: "project", id }),
          query: { kind: "project", id },
          response: { data: project, warnings: [] },
        },
      });
    },
  };
}

function getOpenModal() {
  const panel = document.querySelector(".modal-panel");
  expect(panel).not.toBeNull();
  return within(panel as HTMLElement);
}

function getSplitHeader() {
  const header = document.querySelector(".split-list-header");
  expect(header).not.toBeNull();
  return within(header as HTMLElement);
}

function getSplitDetail() {
  const detail = document.querySelector(".split-detail");
  expect(detail).not.toBeNull();
  return within(detail as HTMLElement);
}

function getSplitListBody() {
  const body = document.querySelector(".split-list-body");
  expect(body).not.toBeNull();
  return within(body as HTMLElement);
}

async function openProjectsView() {
  const projectsBtn = await screen.findByText(/Manage projects/i);
  fireEvent.click(projectsBtn);
  await screen.findByPlaceholderText("Search projects...");
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Web announcement controls aligned with fdn announcementAuthority", () => {
  it("shows Founder global and active-project announcement controls while excluding archived projects", async () => {
    const founderSnapshot = makeSnapshot({ id: FOUNDER_ID, name: "SimFounder", founder: true });
    setupAnnouncementApi({ snapshot: founderSnapshot });

    render(<App />);

    // Agents view: Founder sees both Announce and Add agent
    fireEvent.click(await screen.findByTestId("sidebar-agents"));
    await screen.findByPlaceholderText("Search agents...");
    expect(getSplitHeader().getByRole("button", { name: /^Announce$/i })).toBeInTheDocument();
    expect(getSplitHeader().getByRole("button", { name: /Add agent/i })).toBeInTheDocument();

    // Messages view: Founder sees global Announce button and AI assistant
    fireEvent.click(screen.getByTestId("sidebar-messages"));
    await screen.findByPlaceholderText("Search conversations...");
    expect(
      getSplitHeader().getByRole("button", { name: /Announce to all active agents/i }),
    ).toBeInTheDocument();
    expect(getSplitListBody().getByText(/AI assistant/i)).toBeInTheDocument();

    // Projects view: active projects have Announce to project, archived project does not
    fireEvent.click(screen.getByTestId("sidebar-tasks"));
    await openProjectsView();

    await getSplitDetail().findByRole("heading", { name: "Active Delegated Project" });
    expect(getSplitDetail().getByRole("button", { name: /Announce to project/i })).toBeInTheDocument();

    fireEvent.click(getSplitListBody().getByText("Active Other Project"));
    await getSplitDetail().findByRole("heading", { name: "Active Other Project" });
    expect(getSplitDetail().getByRole("button", { name: /Announce to project/i })).toBeInTheDocument();

    fireEvent.click(getSplitListBody().getByText("Archived Delegated Project"));
    await getSplitDetail().findByRole("heading", { name: "Archived Delegated Project" });
    expect(
      getSplitDetail().queryByRole("button", { name: /Announce to project/i }),
    ).not.toBeInTheDocument();
  });

  it("enables global and delegated active-project announcements for an active delegate only, and sends both", async () => {
    const delegateSnapshot = makeSnapshot({ id: DELEGATE_ID, name: "SimDelegate", founder: false });
    const { mutateRequests } = setupAnnouncementApi({ snapshot: delegateSnapshot });

    render(<App />);

    // Agents view: delegate sees Announce but NOT Founder-only Add agent
    fireEvent.click(await screen.findByTestId("sidebar-agents"));
    expect(await screen.findByRole("button", { name: /^Announce$/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Add agent/i })).not.toBeInTheDocument();

    // Messages view: delegate sees global Announce megaphone, NOT Founder AI assistant
    fireEvent.click(screen.getByTestId("sidebar-messages"));
    const msgAnnounceBtn = await screen.findByRole("button", {
      name: /Announce to all active agents/i,
    });
    expect(screen.queryByText(/AI assistant/i)).not.toBeInTheDocument();

    // Send one global announcement from Messages
    fireEvent.click(msgAnnounceBtn);
    let modal = getOpenModal();
    const globalSendBtn = await modal.findByRole("button", { name: /Send to 2 recipient\(s\)/i });
    expect(globalSendBtn).toBeEnabled();
    expect(modal.getByText("SimFounder")).toBeInTheDocument();
    expect(modal.getByText("SimObserver")).toBeInTheDocument();
    fireEvent.change(modal.getByPlaceholderText("Announcement title"), {
      target: { value: "Delegate global heads-up" },
    });
    fireEvent.change(modal.getByPlaceholderText("Write announcement details..."), {
      target: { value: "Global notice from active-project delegate." },
    });
    fireEvent.click(globalSendBtn);

    await waitFor(() => {
      expect(document.querySelector(".modal-panel")).toBeNull();
    });
    expect(mutateRequests).toHaveLength(1);
    expect(mutateRequests[0]).toMatchObject({
      mutation: {
        kind: "announcementSend",
        body: {
          scope: "global",
          project_id: "",
          project_epoch: 0,
          kind: "request",
          title: "Delegate global heads-up",
          body: "Global notice from active-project delegate.",
          recipient_ids: [FOUNDER_ID, OBSERVER_ID],
        },
      },
    });

    // Projects view: enabled ONLY on Active Delegated Project, hidden on other active & archived projects
    fireEvent.click(screen.getByTestId("sidebar-tasks"));
    await openProjectsView();

    await screen.findByRole("heading", { name: "Active Delegated Project" });
    const projectAnnounceBtn = screen.getByRole("button", { name: /Announce to project/i });
    expect(projectAnnounceBtn).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: /Active Other Project/i }));
    await screen.findByRole("heading", { name: "Active Other Project" });
    expect(screen.queryByRole("button", { name: /Announce to project/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Archived Delegated Project/i }));
    await screen.findByRole("heading", { name: "Archived Delegated Project" });
    expect(screen.queryByRole("button", { name: /Announce to project/i })).not.toBeInTheDocument();

    // Return to delegated active project, preview, and explicitly send
    fireEvent.click(screen.getByRole("button", { name: /Active Delegated Project/i }));
    await screen.findByRole("heading", { name: "Active Delegated Project" });
    fireEvent.click(screen.getByRole("button", { name: /Announce to project/i }));

    modal = getOpenModal();
    const projectSendBtn = await modal.findByRole("button", { name: /Send to 2 recipient\(s\)/i });
    expect(modal.getByText(/Reviewed Audience \(Epoch 2\)/i)).toBeInTheDocument();
    fireEvent.change(modal.getByPlaceholderText("Announcement title"), {
      target: { value: "Delegate project update" },
    });
    fireEvent.change(modal.getByPlaceholderText("Write announcement details..."), {
      target: { value: "Project update at epoch 2." },
    });
    fireEvent.click(projectSendBtn);

    await waitFor(() => {
      expect(document.querySelector(".modal-panel")).toBeNull();
    });
    expect(mutateRequests).toHaveLength(2);
    expect(mutateRequests[1]).toMatchObject({
      mutation: {
        kind: "announcementSend",
        body: {
          scope: "project",
          project_id: PROJECT_ACTIVE_DELEGATED_ID,
          project_epoch: 2,
          kind: "request",
          title: "Delegate project update",
          body: "Project update at epoch 2.",
          recipient_ids: [FOUNDER_ID, OBSERVER_ID],
        },
      },
    });
  });

  it("preserves Manual mode gating for active delegates in AI mode while allowing audience preview", async () => {
    const aiDelegateSnapshot = makeSnapshot({
      id: DELEGATE_ID,
      name: "SimDelegate",
      founder: false,
      mode: "ai",
    });
    const { mutateRequests } = setupAnnouncementApi({ snapshot: aiDelegateSnapshot });

    render(<App />);

    fireEvent.click(await screen.findByTestId("sidebar-agents"));
    fireEvent.click(await screen.findByRole("button", { name: /^Announce$/i }));

    const modal = getOpenModal();
    const sendBtn = await modal.findByRole("button", { name: /Send to 2 recipient\(s\)/i });
    expect(sendBtn).toBeDisabled();
    expect(modal.getByRole("alert")).toHaveTextContent(
      /Sending announcements requires connected Manual mode/i,
    );

    fireEvent.click(sendBtn);
    expect(mutateRequests).toHaveLength(0);
  });

  it("preserves stale epoch conflict handling, explicit Refresh audience, and retry for an active delegate", async () => {
    const delegateSnapshot = makeSnapshot({ id: DELEGATE_ID, name: "SimDelegate", founder: false });
    let currentEpoch = 2;
    const { mutateRequests, setProjects } = setupAnnouncementApi({
      snapshot: delegateSnapshot,
      onAudience: (query) =>
        jsonResponse({
          ok: true,
          response: {
            data: {
              actor_id: DELEGATE_ID,
              scope: query.scope ?? "project",
              project_id: query.project ?? PROJECT_ACTIVE_DELEGATED_ID,
              project_epoch: currentEpoch,
              recipients: [
                { agent_id: FOUNDER_ID, name: "SimFounder" },
                { agent_id: OBSERVER_ID, name: "SimObserver" },
              ],
            },
            warnings: [],
          },
        }),
      onMutate: (payload) => {
        const mut = payload.mutation as JSONObject;
        const body = mut.body as JSONObject;
        if (body.project_epoch !== currentEpoch) {
          return jsonResponse(
            {
              ok: false,
              error: {
                code: "conflict",
                message:
                  "announcement audience or project epoch changed; review the current recipients before a new proposal",
                retryable: false,
              },
              snapshot: delegateSnapshot,
            },
            400,
          );
        }
        return jsonResponse({
          ok: true,
          response: { data: { id: "announcement_epoch3", deliveries: [] }, warnings: [] },
          proposal: { id: "ui_ann_epoch3", state: "accepted", result: { id: "announcement_epoch3" } },
          snapshot: delegateSnapshot,
        });
      },
    });

    render(<App />);
    await openProjectsView();
    await screen.findByRole("heading", { name: "Active Delegated Project" });
    fireEvent.click(screen.getByRole("button", { name: /Announce to project/i }));

    const modal = getOpenModal();
    await modal.findByRole("button", { name: /Send to 2 recipient\(s\)/i });
    expect(modal.getByText(/Reviewed Audience \(Epoch 2\)/i)).toBeInTheDocument();

    fireEvent.change(modal.getByPlaceholderText("Announcement title"), {
      target: { value: "Epoch check" },
    });
    fireEvent.change(modal.getByPlaceholderText("Write announcement details..."), {
      target: { value: "Verify stale epoch conflict and explicit refresh." },
    });

    // Advance epoch on server before delegate submits
    currentEpoch = 3;
    setProjects(
      defaultProjects().map((p) =>
        p.id === PROJECT_ACTIVE_DELEGATED_ID ? { ...p, epoch: 3, revision: 3 } : p,
      ),
    );

    fireEvent.click(modal.getByRole("button", { name: /Send to 2 recipient\(s\)/i }));

    await waitFor(() => {
      expect(modal.getByRole("alert")).toHaveTextContent(/announcement audience or project epoch changed/i);
    });
    expect(mutateRequests).toHaveLength(1);
    expect((mutateRequests[0].mutation as JSONObject).body).toMatchObject({ project_epoch: 2 });
    // Draft stays preserved
    expect(modal.getByPlaceholderText("Announcement title")).toHaveValue("Epoch check");

    // Explicit Refresh audience loads Epoch 3 and clears the stale send error
    fireEvent.click(modal.getByRole("button", { name: /Refresh audience/i }));
    await waitFor(() => {
      expect(modal.getByText(/Reviewed Audience \(Epoch 3\)/i)).toBeInTheDocument();
    });
    expect(modal.queryByRole("alert")).not.toBeInTheDocument();

    // Retry succeeds with Epoch 3
    fireEvent.click(modal.getByRole("button", { name: /Send to 2 recipient\(s\)/i }));
    await waitFor(() => {
      expect(document.querySelector(".modal-panel")).toBeNull();
    });
    expect(mutateRequests).toHaveLength(2);
    expect((mutateRequests[1].mutation as JSONObject).body).toMatchObject({ project_epoch: 3 });
  });

  it("revokes announcement controls and open modal send immediately after loss of delegation", async () => {
    const delegateSnapshot = makeSnapshot({ id: DELEGATE_ID, name: "SimDelegate", founder: false });
    const { pushProjectsObservation, mutateRequests } = setupAnnouncementApi({
      snapshot: delegateSnapshot,
    });

    render(<App />);
    await openProjectsView();
    await screen.findByRole("heading", { name: "Active Delegated Project" });
    fireEvent.click(screen.getByRole("button", { name: /Announce to project/i }));

    const modal = getOpenModal();
    await modal.findByRole("button", { name: /Send to 2 recipient\(s\)/i });

    // Revoke SimDelegate's active project delegation live over WS observation
    const revokedProjects = defaultProjects().map((p) =>
      p.id === PROJECT_ACTIVE_DELEGATED_ID ? { ...p, delegates: [FOUNDER_ID], epoch: 3 } : p,
    );
    await act(async () => {
      pushProjectsObservation(revokedProjects);
    });

    await waitFor(() => {
      expect(modal.getByRole("button", { name: /Send to 0 recipient\(s\)/i })).toBeDisabled();
    });
    expect(modal.getByText(/Audience preview unavailable/i)).toBeInTheDocument();
    expect(modal.getByRole("alert")).toHaveTextContent(
      /Project announcements require current authority for that active project/i,
    );
    fireEvent.click(modal.getByRole("button", { name: /Send to 0 recipient\(s\)/i }));
    expect(mutateRequests).toHaveLength(0);

    // Close modal -> Projects, Agents, and Messages controls are all revoked
    fireEvent.click(modal.getByRole("button", { name: /^Cancel$/i }));
    await waitFor(() => {
      expect(document.querySelector(".modal-panel")).toBeNull();
    });
    expect(screen.queryByRole("button", { name: /Announce to project/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("sidebar-agents"));
    await screen.findByPlaceholderText("Search agents...");
    expect(screen.queryByRole("button", { name: /^Announce$/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("sidebar-messages"));
    await screen.findByPlaceholderText("Search conversations...");
    expect(
      screen.queryByRole("button", { name: /Announce to all active agents/i }),
    ).not.toBeInTheDocument();
  });

  it("hides all announcement controls for an archived-project-only delegate and for an observer, and blocks observer modal preview/send", async () => {
    // 1. Archived-project-only delegate (not delegated on any active project)
    const archivedOnlyProjects = defaultProjects().map((p) =>
      p.id === PROJECT_ACTIVE_DELEGATED_ID ? { ...p, delegates: [FOUNDER_ID] } : p,
    );
    const archivedOnlyDelegate = makeSnapshot({
      id: DELEGATE_ID,
      name: "SimDelegate",
      founder: false,
    });
    setupAnnouncementApi({ snapshot: archivedOnlyDelegate, projects: archivedOnlyProjects });

    const { unmount } = render(<App />);
    fireEvent.click(await screen.findByTestId("sidebar-agents"));
    await screen.findByPlaceholderText("Search agents...");
    expect(screen.queryByRole("button", { name: /^Announce$/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("sidebar-messages"));
    await screen.findByPlaceholderText("Search conversations...");
    expect(
      screen.queryByRole("button", { name: /Announce to all active agents/i }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("sidebar-tasks"));
    await openProjectsView();
    await screen.findByRole("heading", { name: "Active Delegated Project" });
    expect(screen.queryByRole("button", { name: /Announce to project/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Archived Delegated Project/i }));
    await screen.findByRole("heading", { name: "Archived Delegated Project" });
    expect(screen.queryByRole("button", { name: /Announce to project/i })).not.toBeInTheDocument();
    unmount();

    // 2. Observer across all three workspaces
    const observerSnapshot = makeSnapshot({ id: OBSERVER_ID, name: "SimObserver", founder: false });
    const { mutateRequests } = setupAnnouncementApi({ snapshot: observerSnapshot });

    const { unmount: unmountObserver } = render(<App />);
    fireEvent.click(await screen.findByTestId("sidebar-agents"));
    await screen.findByPlaceholderText("Search agents...");
    expect(screen.queryByRole("button", { name: /^Announce$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Add agent/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("sidebar-messages"));
    await screen.findByPlaceholderText("Search conversations...");
    expect(
      screen.queryByRole("button", { name: /Announce to all active agents/i }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("sidebar-tasks"));
    await openProjectsView();
    await screen.findByRole("heading", { name: "Active Delegated Project" });
    expect(screen.queryByRole("button", { name: /Announce to project/i })).not.toBeInTheDocument();
    unmountObserver();

    // 3. Direct observer modal preview returns server denial and keeps Send disabled
    render(
      <AppProvider>
        <AnnouncementModal request={{ id: "ann_obs", scope: "global" }} />
      </AppProvider>,
    );
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        /global announcements require Founder or a current active-project delegate/i,
      );
    });
    const blockedSend = screen.getByRole("button", { name: /Send to 0 recipient\(s\)/i });
    expect(blockedSend).toBeDisabled();
    fireEvent.click(blockedSend);
    expect(mutateRequests).toHaveLength(0);
  });

  it("refreshes project authority and disables send when server rejects a revoked delegate on submit", async () => {
    const delegateSnapshot = makeSnapshot({ id: DELEGATE_ID, name: "SimDelegate", founder: false });
    const { setProjects, mutateRequests } = setupAnnouncementApi({
      snapshot: delegateSnapshot,
      onMutate: () =>
        jsonResponse(
          {
            ok: false,
            error: {
              code: "permission-denied",
              message: "project announcements require current authority for that active project",
              retryable: false,
            },
            snapshot: delegateSnapshot,
          },
          403,
        ),
    });

    render(<App />);
    await openProjectsView();
    await getSplitDetail().findByRole("heading", { name: "Active Delegated Project" });
    fireEvent.click(getSplitDetail().getByRole("button", { name: /Announce to project/i }));

    const modal = getOpenModal();
    const sendBtn = await modal.findByRole("button", { name: /Send to 2 recipient\(s\)/i });
    fireEvent.change(modal.getByPlaceholderText("Announcement title"), {
      target: { value: "Post-revocation submit" },
    });
    fireEvent.change(modal.getByPlaceholderText("Write announcement details..."), {
      target: { value: "Should fail and sync revoked project authority." },
    });

    // Revoke on server before WS update arrives
    setProjects(
      defaultProjects().map((p) =>
        p.id === PROJECT_ACTIVE_DELEGATED_ID ? { ...p, delegates: [FOUNDER_ID], epoch: 3 } : p,
      ),
    );

    fireEvent.click(sendBtn);

    await waitFor(() => {
      expect(modal.getByRole("button", { name: /Send to 0 recipient\(s\)/i })).toBeDisabled();
    });
    const alerts = modal.getAllByRole("alert");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toHaveTextContent(
      /project announcements require current authority for that active project/i,
    );
    expect(mutateRequests).toHaveLength(1);

    fireEvent.click(modal.getByRole("button", { name: /^Cancel$/i }));
    await waitFor(() => {
      expect(document.querySelector(".modal-panel")).toBeNull();
    });
    expect(
      getSplitDetail().queryByRole("button", { name: /Announce to project/i }),
    ).not.toBeInTheDocument();
  });

  it("revokes announcement controls and open modal send when cached single and observed list snapshots share the exact same loadedAt millisecond", async () => {
    const fixedNow = 1_798_660_000_000;
    vi.spyOn(Date, "now").mockReturnValue(fixedNow);

    const delegateSnapshot = makeSnapshot({ id: DELEGATE_ID, name: "SimDelegate", founder: false });
    const { pushProjectsObservation, mutateRequests } = setupAnnouncementApi({
      snapshot: delegateSnapshot,
    });

    render(<App />);
    await openProjectsView();
    await getSplitDetail().findByRole("heading", { name: "Active Delegated Project" });
    await waitFor(() => {
      expect(getSplitDetail().getByText(/Epoch 2 · Rev 2/i)).toBeInTheDocument();
    });

    fireEvent.click(getSplitDetail().getByRole("button", { name: /Announce to project/i }));
    const modal = getOpenModal();
    const initialSendBtn = await modal.findByRole("button", { name: /Send to 2 recipient\(s\)/i });
    expect(initialSendBtn).toBeEnabled();
    expect(modal.getByText("SimFounder")).toBeInTheDocument();
    expect(modal.getByText("SimObserver")).toBeInTheDocument();

    // Deliver rev-3/epoch-3 revocation in the exact same millisecond as the cached rev-2 single record
    const revokedProjects = defaultProjects().map((p) =>
      p.id === PROJECT_ACTIVE_DELEGATED_ID
        ? { ...p, delegates: [FOUNDER_ID], revision: 3, epoch: 3 }
        : p,
    );
    await act(async () => {
      pushProjectsObservation(revokedProjects);
    });

    await waitFor(() => {
      expect(modal.getByRole("button", { name: /Send to 0 recipient\(s\)/i })).toBeDisabled();
    });
    expect(modal.getByText(/Audience preview unavailable/i)).toBeInTheDocument();
    expect(modal.queryByText("SimFounder")).not.toBeInTheDocument();
    expect(modal.queryByText("SimObserver")).not.toBeInTheDocument();
    expect(modal.getByRole("alert")).toHaveTextContent(
      /Project announcements require current authority for that active project/i,
    );
    fireEvent.click(modal.getByRole("button", { name: /Send to 0 recipient\(s\)/i }));
    expect(mutateRequests).toHaveLength(0);

    // Close modal -> Projects, Agents, and Messages controls must all be hidden
    fireEvent.click(modal.getByRole("button", { name: /^Cancel$/i }));
    await waitFor(() => {
      expect(document.querySelector(".modal-panel")).toBeNull();
    });
    expect(getSplitDetail().getByText(/Epoch 3 · Rev 3/i)).toBeInTheDocument();
    expect(
      getSplitDetail().queryByRole("button", { name: /Announce to project/i }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("sidebar-agents"));
    await screen.findByPlaceholderText("Search agents...");
    expect(getSplitHeader().queryByRole("button", { name: /^Announce$/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("sidebar-messages"));
    await screen.findByPlaceholderText("Search conversations...");
    expect(
      getSplitHeader().queryByRole("button", { name: /Announce to all active agents/i }),
    ).not.toBeInTheDocument();
  });

  it("does not restore announcement controls or re-enable Send when a delayed older single-project response arrives after revocation", async () => {
    let nowMs = 1_798_660_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);

    const delegateSnapshot = makeSnapshot({ id: DELEGATE_ID, name: "SimDelegate", founder: false });
    const rev2Project = defaultProjects().find((p) => p.id === PROJECT_ACTIVE_DELEGATED_ID)!;
    let projectReadCount = 0;
    let releaseDelayedSingleRead: ((res: MockResponse) => void) | null = null;

    const { pushProjectsObservation, mutateRequests } = setupAnnouncementApi({
      snapshot: delegateSnapshot,
      onProjectQuery: (projectId) => {
        if (projectId !== PROJECT_ACTIVE_DELEGATED_ID) return undefined;
        projectReadCount += 1;
        if (projectReadCount === 2) {
          return new Promise<MockResponse>((resolve) => {
            releaseDelayedSingleRead = resolve;
          });
        }
        return undefined;
      },
    });

    render(<App />);
    await openProjectsView();
    await getSplitDetail().findByRole("heading", { name: "Active Delegated Project" });
    await waitFor(() => {
      expect(projectReadCount).toBe(1);
    });

    // Open project announcement modal with rev-2 / epoch-2 delegated authority cached
    fireEvent.click(getSplitDetail().getByRole("button", { name: /Announce to project/i }));
    const modal = getOpenModal();
    expect(await modal.findByRole("button", { name: /Send to 2 recipient\(s\)/i })).toBeEnabled();

    // Start a second single-project read (via Refresh audience) and hold its rev-2 response in flight
    nowMs += 100;
    fireEvent.click(modal.getByRole("button", { name: /Refresh audience/i }));
    await waitFor(() => {
      expect(projectReadCount).toBe(2);
      expect(releaseDelayedSingleRead).not.toBeNull();
    });
    expect(await modal.findByRole("button", { name: /Send to 2 recipient\(s\)/i })).toBeEnabled();

    // Deliver rev-3 / epoch-3 projects observation removing SimDelegate before the single read resolves
    nowMs += 100;
    const revokedProjects = defaultProjects().map((p) =>
      p.id === PROJECT_ACTIVE_DELEGATED_ID
        ? { ...p, delegates: [FOUNDER_ID], revision: 3, epoch: 3 }
        : p,
    );
    await act(async () => {
      pushProjectsObservation(revokedProjects);
    });

    await waitFor(() => {
      expect(modal.getByRole("button", { name: /Send to 0 recipient\(s\)/i })).toBeDisabled();
    });
    expect(modal.getByText(/Audience preview unavailable/i)).toBeInTheDocument();

    // Advance local wall-clock time and release the stale rev-2 / epoch-2 single-project response
    nowMs += 5_000;
    await act(async () => {
      releaseDelayedSingleRead?.(
        jsonResponse({ ok: true, response: { data: rev2Project, warnings: [] } }),
      );
      await Promise.resolve();
    });

    // Stale rev-2 response must NOT restore cached audience, re-enable Send, or restore any controls
    expect(modal.getByRole("button", { name: /Send to 0 recipient\(s\)/i })).toBeDisabled();
    expect(modal.getByText(/Audience preview unavailable/i)).toBeInTheDocument();
    expect(modal.queryByText("SimFounder")).not.toBeInTheDocument();
    expect(modal.queryByText("SimObserver")).not.toBeInTheDocument();
    expect(modal.getByRole("alert")).toHaveTextContent(
      /Project announcements require current authority for that active project/i,
    );
    fireEvent.click(modal.getByRole("button", { name: /Send to 0 recipient\(s\)/i }));
    expect(mutateRequests).toHaveLength(0);

    fireEvent.click(modal.getByRole("button", { name: /^Cancel$/i }));
    await waitFor(() => {
      expect(document.querySelector(".modal-panel")).toBeNull();
    });
    expect(getSplitDetail().getByText(/Epoch 3 · Rev 3/i)).toBeInTheDocument();
    expect(
      getSplitDetail().queryByRole("button", { name: /Announce to project/i }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("sidebar-agents"));
    await screen.findByPlaceholderText("Search agents...");
    expect(getSplitHeader().queryByRole("button", { name: /^Announce$/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("sidebar-messages"));
    await screen.findByPlaceholderText("Search conversations...");
    expect(
      getSplitHeader().queryByRole("button", { name: /Announce to all active agents/i }),
    ).not.toBeInTheDocument();
  });

  it("keeps global announcement modal blocked when a delayed older projects-list response lands after single-project revocation", async () => {
    let nowMs = 1_798_660_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);

    const delegateSnapshot = makeSnapshot({ id: DELEGATE_ID, name: "SimDelegate", founder: false });
    const rev2Projects = defaultProjects();
    let projectsListCalls = 0;
    let releaseDelayedListRead: ((res: MockResponse) => void) | null = null;

    const { pushProjectObservation, mutateRequests } = setupAnnouncementApi({
      snapshot: delegateSnapshot,
      onProjectsQuery: () => {
        projectsListCalls += 1;
        if (projectsListCalls === 2) {
          return new Promise<MockResponse>((resolve) => {
            releaseDelayedListRead = resolve;
          });
        }
        return undefined;
      },
    });

    render(<App />);
    fireEvent.click(await screen.findByTestId("sidebar-messages"));
    const globalAnnounceBtn = await screen.findByRole("button", {
      name: /Announce to all active agents/i,
    });
    fireEvent.click(globalAnnounceBtn);

    const modal = getOpenModal();
    expect(await modal.findByRole("button", { name: /Send to 2 recipient\(s\)/i })).toBeEnabled();

    // Start a projects-list refresh and hold its rev-2 response
    nowMs += 100;
    fireEvent.click(modal.getByRole("button", { name: /Refresh audience/i }));
    await waitFor(() => {
      expect(projectsListCalls).toBe(2);
      expect(releaseDelayedListRead).not.toBeNull();
    });

    // Deliver single-project rev-3 revocation
    nowMs += 100;
    const rev3Revoked = {
      ...rev2Projects.find((p) => p.id === PROJECT_ACTIVE_DELEGATED_ID)!,
      delegates: [FOUNDER_ID],
      revision: 3,
      epoch: 3,
    };
    await act(async () => {
      pushProjectObservation(rev3Revoked);
    });

    await waitFor(() => {
      expect(modal.getByRole("button", { name: /Send to 0 recipient\(s\)/i })).toBeDisabled();
    });
    expect(modal.getByText(/Audience preview unavailable/i)).toBeInTheDocument();
    expect(modal.getByRole("alert")).toHaveTextContent(
      /Global announcements require Founder or a current active-project delegate/i,
    );

    // Release delayed rev-2 projects-list response at a later timestamp
    nowMs += 5_000;
    await act(async () => {
      releaseDelayedListRead?.(
        jsonResponse({ ok: true, response: { data: { items: rev2Projects }, warnings: [] } }),
      );
      await Promise.resolve();
    });

    expect(modal.getByRole("button", { name: /Send to 0 recipient\(s\)/i })).toBeDisabled();
    expect(modal.getByText(/Audience preview unavailable/i)).toBeInTheDocument();
    fireEvent.click(modal.getByRole("button", { name: /Send to 0 recipient\(s\)/i }));
    expect(mutateRequests).toHaveLength(0);

    fireEvent.click(modal.getByRole("button", { name: /^Cancel$/i }));
    await waitFor(() => {
      expect(document.querySelector(".modal-panel")).toBeNull();
    });
    expect(
      getSplitHeader().queryByRole("button", { name: /Announce to all active agents/i }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("sidebar-agents"));
    await screen.findByPlaceholderText("Search agents...");
    expect(getSplitHeader().queryByRole("button", { name: /^Announce$/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("sidebar-tasks"));
    await openProjectsView();
    await getSplitDetail().findByRole("heading", { name: "Active Delegated Project" });
    expect(getSplitDetail().getByText(/Epoch 3 · Rev 3/i)).toBeInTheDocument();
    expect(
      getSplitDetail().queryByRole("button", { name: /Announce to project/i }),
    ).not.toBeInTheDocument();
  });

  it("applies a newer single-project HTTP revocation response after an older same-key project observation arrives in flight", async () => {
    let nowMs = 1_798_660_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);

    const delegateSnapshot = makeSnapshot({ id: DELEGATE_ID, name: "SimDelegate", founder: false });
    const rev2Project = defaultProjects().find((p) => p.id === PROJECT_ACTIVE_DELEGATED_ID)!;
    const rev3RevokedProject = {
      ...rev2Project,
      delegates: [FOUNDER_ID],
      revision: 3,
      epoch: 3,
    };
    let projectReadCount = 0;
    let releaseDeferredProjectRead: ((res: MockResponse) => void) | null = null;

    const { pushProjectObservation, setProjects, mutateRequests } = setupAnnouncementApi({
      snapshot: delegateSnapshot,
      onProjectQuery: (projectId) => {
        if (projectId !== PROJECT_ACTIVE_DELEGATED_ID) return undefined;
        projectReadCount += 1;
        if (projectReadCount === 2) {
          return new Promise<MockResponse>((resolve) => {
            releaseDeferredProjectRead = resolve;
          });
        }
        return undefined;
      },
    });

    render(<App />);
    await openProjectsView();
    await getSplitDetail().findByRole("heading", { name: "Active Delegated Project" });
    await waitFor(() => {
      expect(projectReadCount).toBe(1);
    });

    // Open project announcement modal with rev-2 / epoch-2 delegated authority cached
    fireEvent.click(getSplitDetail().getByRole("button", { name: /Announce to project/i }));
    const modal = getOpenModal();
    expect(await modal.findByRole("button", { name: /Send to 2 recipient\(s\)/i })).toBeEnabled();

    // Defer the second single-project read (via Refresh audience)
    nowMs += 100;
    fireEvent.click(modal.getByRole("button", { name: /Refresh audience/i }));
    await waitFor(() => {
      expect(projectReadCount).toBe(2);
      expect(releaseDeferredProjectRead).not.toBeNull();
    });

    // Emit an older same-key rev-2 project observation while the HTTP read is still pending
    nowMs += 100;
    await act(async () => {
      pushProjectObservation(rev2Project);
    });
    expect(modal.getByRole("button", { name: /Send to 2 recipient\(s\)/i })).toBeEnabled();

    // Resolve the deferred single-project HTTP read with newer rev-3 / epoch-3 removing delegation
    nowMs += 100;
    setProjects(
      defaultProjects().map((p) =>
        p.id === PROJECT_ACTIVE_DELEGATED_ID ? rev3RevokedProject : p,
      ),
    );
    await act(async () => {
      releaseDeferredProjectRead?.(
        jsonResponse({ ok: true, response: { data: rev3RevokedProject, warnings: [] } }),
      );
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(modal.getByRole("button", { name: /Send to 0 recipient\(s\)/i })).toBeDisabled();
    });
    expect(modal.getByText(/Audience preview unavailable/i)).toBeInTheDocument();
    expect(modal.queryByText("SimFounder")).not.toBeInTheDocument();
    expect(modal.queryByText("SimObserver")).not.toBeInTheDocument();
    expect(modal.getByRole("alert")).toHaveTextContent(
      /Project announcements require current authority for that active project/i,
    );
    fireEvent.click(modal.getByRole("button", { name: /Send to 0 recipient\(s\)/i }));
    expect(mutateRequests).toHaveLength(0);

    // Close modal -> Projects, Agents, and Messages controls reflect rev-3 revocation
    fireEvent.click(modal.getByRole("button", { name: /^Cancel$/i }));
    await waitFor(() => {
      expect(document.querySelector(".modal-panel")).toBeNull();
    });
    expect(getSplitDetail().getByText(/Epoch 3 · Rev 3/i)).toBeInTheDocument();
    expect(
      getSplitDetail().queryByRole("button", { name: /Announce to project/i }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("sidebar-agents"));
    await screen.findByPlaceholderText("Search agents...");
    expect(getSplitHeader().queryByRole("button", { name: /^Announce$/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("sidebar-messages"));
    await screen.findByPlaceholderText("Search conversations...");
    expect(
      getSplitHeader().queryByRole("button", { name: /Announce to all active agents/i }),
    ).not.toBeInTheDocument();
  });

  it("applies a newer projects-list HTTP revocation response after an older same-key projects observation arrives in flight", async () => {
    let nowMs = 1_798_660_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);

    const delegateSnapshot = makeSnapshot({ id: DELEGATE_ID, name: "SimDelegate", founder: false });
    const rev2Projects = defaultProjects();
    const rev3RevokedProjects = rev2Projects.map((p) =>
      p.id === PROJECT_ACTIVE_DELEGATED_ID
        ? { ...p, delegates: [FOUNDER_ID], revision: 3, epoch: 3 }
        : p,
    );
    let projectsListCalls = 0;
    let releaseDeferredListRead: ((res: MockResponse) => void) | null = null;

    const { pushProjectsObservation, setProjects, mutateRequests } = setupAnnouncementApi({
      snapshot: delegateSnapshot,
      onProjectsQuery: () => {
        projectsListCalls += 1;
        if (projectsListCalls === 2) {
          return new Promise<MockResponse>((resolve) => {
            releaseDeferredListRead = resolve;
          });
        }
        return undefined;
      },
    });

    render(<App />);
    fireEvent.click(await screen.findByTestId("sidebar-messages"));
    const globalAnnounceBtn = await screen.findByRole("button", {
      name: /Announce to all active agents/i,
    });
    fireEvent.click(globalAnnounceBtn);

    const modal = getOpenModal();
    expect(await modal.findByRole("button", { name: /Send to 2 recipient\(s\)/i })).toBeEnabled();

    // Defer the second projects-list read (via Refresh audience)
    nowMs += 100;
    fireEvent.click(modal.getByRole("button", { name: /Refresh audience/i }));
    await waitFor(() => {
      expect(projectsListCalls).toBe(2);
      expect(releaseDeferredListRead).not.toBeNull();
    });

    // Emit an older same-key rev-2 projects observation while the HTTP read is still pending
    nowMs += 100;
    await act(async () => {
      pushProjectsObservation(rev2Projects);
    });
    expect(modal.getByRole("button", { name: /Send to 2 recipient\(s\)/i })).toBeEnabled();

    // Resolve the deferred projects-list HTTP read with newer rev-3 / epoch-3 removing delegation
    nowMs += 100;
    setProjects(rev3RevokedProjects);
    await act(async () => {
      releaseDeferredListRead?.(
        jsonResponse({ ok: true, response: { data: { items: rev3RevokedProjects }, warnings: [] } }),
      );
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(modal.getByRole("button", { name: /Send to 0 recipient\(s\)/i })).toBeDisabled();
    });
    expect(modal.getByText(/Audience preview unavailable/i)).toBeInTheDocument();
    expect(modal.getByRole("alert")).toHaveTextContent(
      /Global announcements require Founder or a current active-project delegate/i,
    );
    fireEvent.click(modal.getByRole("button", { name: /Send to 0 recipient\(s\)/i }));
    expect(mutateRequests).toHaveLength(0);

    fireEvent.click(modal.getByRole("button", { name: /^Cancel$/i }));
    await waitFor(() => {
      expect(document.querySelector(".modal-panel")).toBeNull();
    });
    expect(
      getSplitHeader().queryByRole("button", { name: /Announce to all active agents/i }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("sidebar-agents"));
    await screen.findByPlaceholderText("Search agents...");
    expect(getSplitHeader().queryByRole("button", { name: /^Announce$/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("sidebar-tasks"));
    await openProjectsView();
    await getSplitDetail().findByRole("heading", { name: "Active Delegated Project" });
    expect(getSplitDetail().getByText(/Epoch 3 · Rev 3/i)).toBeInTheDocument();
    expect(
      getSplitDetail().queryByRole("button", { name: /Announce to project/i }),
    ).not.toBeInTheDocument();
  });
});
