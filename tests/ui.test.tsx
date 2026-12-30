import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { MarkdownContent } from "../src/components/MarkdownContent";
import { AppProvider } from "../src/state/AppContext";
import type { ReadQuery } from "../shared/types";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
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

  it("navigates real room message, publication version, note, Adhoc, room, and project links while leaving malformed IDs as text", async () => {
    window.HTMLElement.prototype.scrollIntoView = vi.fn();

    const founderId = "agent_11111111111111111111111111111111";
    const workerId = "agent_22222222222222222222222222222222";
    const projectAId = "project_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const projectBId = "project_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const roomAId = "room_cccccccccccccccccccccccccccccccc";
    const taskId = "task_dddddddddddddddddddddddddddddddd";
    const authRoomMsgId = "room_message_0196a1b2c3d4e5f60123456789abcdef";
    const deniedRoomMsgId = "room_message_0196a1b2c3d4e5f6fedcba9876543210";
    const pubId = "publication_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
    const pubVerId = "publication_version_1234567890abcdef1234567890abcdef";
    const overlongRoomMsgId = `${authRoomMsgId}0`;

    const queries: ReadQuery[] = [];
    const now = Math.floor(Date.now() / 1000);

    const taskDescription = [
      `Authorized room message: @${authRoomMsgId}`,
      `Denied room message: @${deniedRoomMsgId}`,
      `Publication version: @${pubVerId}`,
      `Company note: @note_company`,
      `Project B note: @note_${projectBId}`,
      `Adhoc note: @note_project_adhoc`,
      `Worker note: @note_${workerId}`,
      `Adhoc project: @project_adhoc and [Adhoc Markdown Link](foundation://entity/project_adhoc)`,
      `Ordinary project: @${projectAId}`,
      `Ordinary room: @${roomAId}`,
      `Malformed IDs: @room_message_bad @${overlongRoomMsgId} @${authRoomMsgId}/extra ${pubVerId}/extra @note_company/extra @project_adhoc/extra @{project_adhoc @{note_company/extra} @{${authRoomMsgId}/extra} @publication_version_short @note_project_bad @project_adhoc_extra [Broken](foundation://entity/room_message_bad) [BrokenPath](foundation://entity/${authRoomMsgId}/extra)`,
    ].join("\n\n");

    const okJson = (payload: unknown) => ({
      ok: true,
      status: 200,
      json: async () => payload,
    });
    const errJson = (status: number, code: string, message: string) => ({
      ok: false,
      status,
      json: async () => ({ ok: false, error: { code, message } }),
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/api/connection") {
          return okJson({
            ok: true,
            snapshot: {
              connected: true,
              preview: false,
              settings: { executable: "/usr/local/bin/agent-cli", configuration: "/tmp/cfg.json" },
              actor: {
                raw: {},
                id: founderId,
                name: "SimFounder",
                mode: "manual",
                revision: 1,
                founder: true,
                active: true,
              },
              availableCommands: [],
              unresolvedCount: 0,
            },
          });
        }
        if (url === "/api/subscriptions") return okJson({ ok: true });
        if (url === "/api/proposals") return okJson({ ok: true, items: [] });
        if (url === "/api/saved-filters") return okJson({ ok: true, items: [] });
        if (url === "/api/chat/conversations") return okJson({ ok: true, items: [] });
        if (url === "/api/chat/providers") return okJson({ ok: true, providers: [] });

        if (url === "/api/query") {
          const q = JSON.parse(String(init?.body ?? "{}")) as ReadQuery;
          queries.push(q);
          const ok = (data: unknown) =>
            okJson({ ok: true, response: { data, operation_id: null, warnings: [] } });

          switch (q.kind) {
            case "agents":
              return ok({
                items: [
                  { id: founderId, name: "SimFounder", founder: true, active: true, mode: "manual", revision: 1 },
                  { id: workerId, name: "SimWorker", founder: false, active: true, mode: "ai", revision: 1 },
                ],
              });
            case "projects":
              // Intentionally omit project_adhoc initially to test lazy single-record fetch on click.
              return ok({
                items: [
                  {
                    id: projectAId,
                    name: "Alpha Project",
                    description: "Primary ordinary project fixture.",
                    owner_id: founderId,
                    delegates: [founderId],
                    revision: 1,
                    epoch: 1,
                  },
                  {
                    id: projectBId,
                    name: "Beta Project",
                    description: "Secondary project with its own note.",
                    owner_id: founderId,
                    delegates: [founderId],
                    revision: 1,
                    epoch: 1,
                  },
                ],
              });
            case "project":
              if (q.id === "project_adhoc") {
                return ok({
                  id: "project_adhoc",
                  name: "Adhoc",
                  description: "Reserved project for standalone adhoc tasks.",
                  owner_id: founderId,
                  delegates: [founderId],
                  revision: 1,
                  epoch: 1,
                });
              }
              if (q.id === projectAId) {
                return ok({
                  id: projectAId,
                  name: "Alpha Project",
                  description: "Primary ordinary project fixture.",
                  owner_id: founderId,
                  delegates: [founderId],
                  revision: 1,
                  epoch: 1,
                });
              }
              return errJson(404, "not-found", `Project ${q.id} not found.`);
            case "rooms":
              return ok({
                items: [
                  {
                    id: roomAId,
                    kind: "project",
                    name: "Alpha Room",
                    project_id: projectAId,
                    member_ids: [founderId, workerId],
                    unread_count: 0,
                    last_message_at: now - 60,
                  },
                ],
              });
            case "room":
              if (q.id === roomAId) {
                return ok({
                  id: roomAId,
                  kind: "project",
                  name: "Alpha Room",
                  project_id: projectAId,
                  member_ids: [founderId, workerId],
                  unread_count: 0,
                  last_message_at: now - 60,
                });
              }
              return errJson(404, "not-found", `Room ${q.id} not found.`);
            case "roomMessages":
              if (q.id === roomAId) {
                return ok({
                  items: [
                    {
                      id: authRoomMsgId,
                      room_id: roomAId,
                      sender_id: workerId,
                      body: "Authorized room message body inside Alpha Room.",
                      created_at: now - 60,
                    },
                  ],
                });
              }
              return ok({ items: [] });
            case "roomMessage":
              if (q.id === authRoomMsgId) {
                return ok({
                  id: authRoomMsgId,
                  room_id: roomAId,
                  sender_id: workerId,
                  body: "Authorized room message body inside Alpha Room.",
                  created_at: now - 60,
                });
              }
              if (q.id === deniedRoomMsgId) {
                return errJson(403, "permission-denied", "Room message is private to room members.");
              }
              return errJson(404, "not-found", `Room message ${q.id} not found.`);
            case "publications":
              return ok({
                items: [
                  {
                    id: pubId,
                    kind: "skill",
                    title: "Entity Resolution Guide",
                    scope: "company",
                    body: "Published guide body.",
                    revision: 2,
                    version_id: pubVerId,
                    created_at: now - 120,
                    updated_at: now - 30,
                  },
                ],
              });
            case "publicationVersion":
              if (q.id === pubVerId) {
                return ok({
                  id: pubVerId,
                  publication_id: pubId,
                  publication: {
                    id: pubId,
                    version_id: pubVerId,
                    kind: "skill",
                    scope: "company",
                    title: "Entity Resolution Guide",
                    body: "Exact immutable publication version content.",
                    revision: 2,
                    created_at: now - 120,
                    updated_at: now - 30,
                  },
                });
              }
              return errJson(404, "not-found", `Publication version ${q.id} not found.`);
            case "note":
              if (q.scope === "company") {
                return ok({
                  id: "note_company",
                  scope: "company",
                  target_id: "",
                  content: "Company note authoritative content.",
                  revision: 3,
                  updated_at: now - 50,
                });
              }
              if (q.scope === "project" && q.id === projectBId) {
                return ok({
                  id: `note_${projectBId}`,
                  scope: "project",
                  target_id: projectBId,
                  content: "Beta project note authoritative content.",
                  revision: 2,
                  updated_at: now - 40,
                });
              }
              if (q.scope === "project" && q.id === "project_adhoc") {
                return ok({
                  id: "note_project_adhoc",
                  scope: "project",
                  target_id: "project_adhoc",
                  content: "Adhoc project note authoritative content.",
                  revision: 1,
                  updated_at: now - 30,
                });
              }
              if (q.scope === "agent" && q.id === workerId) {
                return ok({
                  id: `note_${workerId}`,
                  scope: "agent",
                  target_id: workerId,
                  content: "SimWorker agent note authoritative content.",
                  revision: 4,
                  updated_at: now - 20,
                });
              }
              return errJson(404, "not-found", "Note target not found.");
            case "noteHistory":
              return ok({ items: [] });
            case "tasks":
              return ok({
                items: [
                  {
                    id: taskId,
                    title: "Entity Link Matrix Fixture",
                    project_id: projectAId,
                    assignee_id: workerId,
                    status: "todo",
                    priority: 2,
                    importance: "normal",
                    description: taskDescription,
                    acceptance_criteria: "Every valid link opens the right record.",
                    revision: 1,
                    spec_generation: 1,
                    result_generation: 0,
                    created_at: now - 300,
                    updated_at: now - 10,
                  },
                ],
                total: 1,
              });
            case "task":
              return ok({
                id: taskId,
                title: "Entity Link Matrix Fixture",
                project_id: projectAId,
                assignee_id: workerId,
                status: "todo",
                priority: 2,
                importance: "normal",
                description: taskDescription,
                acceptance_criteria: "Every valid link opens the right record.",
                revision: 1,
                spec_generation: 1,
                result_generation: 0,
                created_at: now - 300,
                updated_at: now - 10,
              });
            case "taskSummary":
              return ok({ counts: { todo: 1 }, total: 1 });
            case "discussion":
            case "runs":
            case "taskHistory":
            case "mentions":
            case "files":
            case "inbox":
              return ok({ items: [] });
            case "taskRecurrence":
              return ok({ configured: false });
            case "work":
              return ok({ state: "idle" });
            default:
              return ok({});
          }
        }
        return okJson({ ok: true });
      }),
    );

    vi.stubGlobal(
      "WebSocket",
      class {
        close() {}
      },
    );

    const { container } = render(<App />);

    // Open the fixture task from TaskWorkspace
    const taskButton = await screen.findByText("Entity Link Matrix Fixture");
    fireEvent.click(taskButton);

    // Wait for the description links to render
    await waitFor(() => {
      expect(
        container.querySelector(`button.entity-link[title="Open roomMessage: ${authRoomMsgId}"]`),
      ).toBeTruthy();
    });

    // Verify malformed IDs remain plain text (no matching entity-link buttons in Description)
    const descriptionCard = Array.from(container.querySelectorAll(".card")).find(
      (card) => card.querySelector(".card-title")?.textContent?.trim() === "Description",
    );
    expect(descriptionCard).toBeTruthy();
    const linkTitles = Array.from(descriptionCard!.querySelectorAll("button.entity-link")).map((b) =>
      b.getAttribute("title"),
    );
    expect(linkTitles.some((t) => t?.includes("room_message_bad"))).toBe(false);
    expect(linkTitles.some((t) => t?.includes(overlongRoomMsgId))).toBe(false);
    expect(linkTitles.some((t) => t?.includes("publication_version_short"))).toBe(false);
    expect(linkTitles.some((t) => t?.includes("note_project_bad"))).toBe(false);
    expect(linkTitles.some((t) => t?.includes("project_adhoc_extra"))).toBe(false);
    expect(linkTitles.some((t) => t === `Open room: ${authRoomMsgId}`)).toBe(false);
    // Count valid entity links: malformed path-suffix and invalid/unfinished braced tokens must not add partial links
    expect(linkTitles).toEqual([
      `Open roomMessage: ${authRoomMsgId}`,
      `Open roomMessage: ${deniedRoomMsgId}`,
      `Open publicationVersion: ${pubVerId}`,
      "Open note: note_company",
      `Open note: note_${projectBId}`,
      "Open note: note_project_adhoc",
      `Open note: note_${workerId}`,
      "Open project: project_adhoc",
      "Open project: project_adhoc",
      `Open project: ${projectAId}`,
      `Open room: ${roomAId}`,
    ]);
    expect(screen.getByText(/@room_message_bad/)).toBeInTheDocument();
    expect(screen.getByText(new RegExp(`@${authRoomMsgId}/extra`))).toBeInTheDocument();
    expect(screen.getByText(/@\{project_adhoc /)).toBeInTheDocument();
    expect(screen.getByText(/@\{note_company\/extra\}/)).toBeInTheDocument();
    expect(screen.getByText(/\[Broken\]\(foundation:\/\/entity\/room_message_bad\)/)).toBeInTheDocument();
    expect(
      screen.getByText(new RegExp(`\\[BrokenPath\\]\\(foundation://entity/${authRoomMsgId}/extra\\)`)),
    ).toBeInTheDocument();

    // 1. Authorized real room_message opens EntityRecordPage as roomMessage (never room!)
    fireEvent.click(
      container.querySelector(`button.entity-link[title="Open roomMessage: ${authRoomMsgId}"]`)!,
    );
    expect(
      (await screen.findAllByText("Authorized room message body inside Alpha Room.")).length,
    ).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(`roomMessage · ${authRoomMsgId}`)).toBeInTheDocument();
    expect(queries.some((q) => q.kind === "roomMessage" && q.id === authRoomMsgId)).toBe(true);
    expect(queries.some((q) => q.kind === "room" && q.id === authRoomMsgId)).toBe(false);

    // 2. Unauthorized real room_message surfaces permission-denied error cleanly (never opens room)
    fireEvent.click(screen.getByRole("button", { name: /Back/i }));
    fireEvent.click(
      container.querySelector(`button.entity-link[title="Open roomMessage: ${deniedRoomMsgId}"]`)!,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Room message is private to room members.",
    );
    expect(queries.some((q) => q.kind === "room" && q.id === deniedRoomMsgId)).toBe(false);

    // 3. Real publication_version opens EntityRecordPage with publication title, revision, and body
    fireEvent.click(screen.getByRole("button", { name: /Back/i }));
    fireEvent.click(
      container.querySelector(`button.entity-link[title="Open publicationVersion: ${pubVerId}"]`)!,
    );
    expect(
      (await screen.findAllByText("Exact immutable publication version content.")).length,
    ).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(`publicationVersion · ${pubVerId}`)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Entity Resolution Guide" })).toBeInTheDocument();

    // 4. Company note opens Shared Notes on company scope
    fireEvent.click(screen.getByRole("button", { name: /Back/i }));
    fireEvent.click(
      container.querySelector(`button.entity-link[title="Open note: note_company"]`)!,
    );
    expect(await screen.findByText("Company note authoritative content.")).toBeInTheDocument();
    expect(screen.getByText("note_company")).toBeInTheDocument();

    // 5. Project B note opens Shared Notes on project scope with Beta Project selected
    fireEvent.click(screen.getByRole("button", { name: /Back/i }));
    fireEvent.click(
      container.querySelector(`button.entity-link[title="Open note: note_${projectBId}"]`)!,
    );
    expect(await screen.findByText("Beta project note authoritative content.")).toBeInTheDocument();
    expect((screen.getByLabelText("Project note target") as HTMLSelectElement).value).toBe(
      projectBId,
    );

    // 6. Adhoc project note opens Shared Notes on project scope with project_adhoc selected
    fireEvent.click(screen.getByRole("button", { name: /Back/i }));
    fireEvent.click(
      container.querySelector(`button.entity-link[title="Open note: note_project_adhoc"]`)!,
    );
    expect(await screen.findByText("Adhoc project note authoritative content.")).toBeInTheDocument();
    expect((screen.getByLabelText("Project note target") as HTMLSelectElement).value).toBe(
      "project_adhoc",
    );

    // 7. Agent note opens Shared Notes on agent scope with SimWorker selected
    fireEvent.click(screen.getByRole("button", { name: /Back/i }));
    fireEvent.click(
      container.querySelector(`button.entity-link[title="Open note: note_${workerId}"]`)!,
    );
    expect(await screen.findByText("SimWorker agent note authoritative content.")).toBeInTheDocument();
    expect((screen.getByLabelText("Agent note target") as HTMLSelectElement).value).toBe(workerId);

    // 8. project_adhoc link fetches and opens Adhoc even when absent from initial project list
    fireEvent.click(screen.getByRole("button", { name: /Back/i }));
    fireEvent.click(
      container.querySelector(`button.entity-link[title="Open project: project_adhoc"]`)!,
    );
    expect(await screen.findByRole("heading", { name: "Adhoc" })).toBeInTheDocument();
    expect(screen.getByText("Reserved project for standalone adhoc tasks.")).toBeInTheDocument();

    // 9. Ordinary project link still opens Alpha Project
    fireEvent.click(screen.getByRole("button", { name: /Back/i }));
    fireEvent.click(
      container.querySelector(`button.entity-link[title="Open project: ${projectAId}"]`)!,
    );
    expect(await screen.findByRole("heading", { name: "Alpha Project" })).toBeInTheDocument();

    // 10. Ordinary room link still opens Alpha Room in Messages
    fireEvent.click(screen.getByRole("button", { name: /Back/i }));
    fireEvent.click(
      container.querySelector(`button.entity-link[title="Open room: ${roomAId}"]`)!,
    );
    expect(
      await screen.findByText("Authorized room message body inside Alpha Room."),
    ).toBeInTheDocument();
    expect(queries.some((q) => q.kind === "room" && q.id === roomAId)).toBe(true);
  });

  it("renders malformed path-suffixed and invalid or unfinished braced references as unchanged text with zero entity links", () => {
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

    const roomMsgId = "room_message_0196a1b2c3d4e5f60123456789abcdef";
    const pubVerId = "publication_version_1234567890abcdef1234567890abcdef";
    const projId = "project_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const agentId = "agent_22222222222222222222222222222222";
    const roomId = "room_cccccccccccccccccccccccccccccccc";

    const malformedCases = [
      `@${roomMsgId}/extra`,
      `${roomMsgId}/extra`,
      `@${pubVerId}/extra`,
      `${pubVerId}/extra`,
      "@note_company/extra",
      "note_company/extra",
      `@note_${projId}/extra`,
      `note_${projId}/extra`,
      "@note_project_adhoc/extra",
      "note_project_adhoc/extra",
      `@note_${agentId}/extra`,
      `note_${agentId}/extra`,
      "@project_adhoc/extra",
      "project_adhoc/extra",
      "@{project_adhoc",
      `@{${roomMsgId}`,
      `@{${pubVerId}`,
      "@{note_company",
      `@{note_${projId}`,
      "@{note_company/extra}",
      "@{project_adhoc/extra}",
      `@{${roomMsgId}/extra}`,
      "@{project_adhoc}/extra",
      "@{note_company}/extra",
      "@{project_adhoc}}",
      "@{{project_adhoc}}",
      "@{@{project_adhoc}}",
      "@{@project_adhoc}",
      "@{project_adhoc extra}",
      "@{ project_adhoc }",
      "{project_adhoc}",
      "project_adhoc}",
      "@project_adhoc?x=1",
      "@project_adhoc#frag",
      `[Bad](foundation://entity/${roomMsgId}/extra)`,
      "[Bad](foundation://entity/note_company/extra)",
      "[Bad](foundation://entity/note_company%2Fextra)",
      "[Bad](foundation://entity/project_adhoc?x=1)",
      "[Bad](foundation://entity/project_adhoc#frag)",
    ];

    for (const sample of malformedCases) {
      const { container } = render(
        <AppProvider>
          <MarkdownContent text={sample} />
        </AppProvider>,
      );
      expect(container.querySelectorAll("button.entity-link"), sample).toHaveLength(0);
      expect(container.textContent, sample).toBe(sample);
      cleanup();
    }

    // Bold/italic wrapped malformed references also remain text without partial links
    for (const wrapped of [
      { md: `**@${roomMsgId}/extra**`, expected: `@${roomMsgId}/extra` },
      { md: `*@{project_adhoc*`, expected: "@{project_adhoc" },
      { md: `**@{note_company/extra}**`, expected: "@{note_company/extra}" },
    ]) {
      const { container } = render(
        <AppProvider>
          <MarkdownContent text={wrapped.md} />
        </AppProvider>,
      );
      expect(container.querySelectorAll("button.entity-link"), wrapped.md).toHaveLength(0);
      expect(container.textContent, wrapped.md).toBe(wrapped.expected);
      cleanup();
    }

    // Valid controls continue to render exact entity-link buttons
    const validControls: Array<{ text: string; expectedTitles: string[] }> = [
      { text: `Check @${roomMsgId}.`, expectedTitles: [`Open roomMessage: ${roomMsgId}`] },
      { text: `Check ${roomMsgId}?`, expectedTitles: [`Open roomMessage: ${roomMsgId}`] },
      { text: `Version @{${pubVerId}}:`, expectedTitles: [`Open publicationVersion: ${pubVerId}`] },
      { text: "Read @note_company now", expectedTitles: ["Open note: note_company"] },
      { text: `Read note_${projId}, @note_project_adhoc, and @{note_${agentId}}!`, expectedTitles: [`Open note: note_${projId}`, "Open note: note_project_adhoc", `Open note: note_${agentId}`] },
      { text: "Open (@project_adhoc) and [Adhoc](foundation://entity/project_adhoc)", expectedTitles: ["Open project: project_adhoc", "Open project: project_adhoc"] },
      { text: `Open @${projId} and @${roomId}`, expectedTitles: [`Open project: ${projId}`, `Open room: ${roomId}`] },
      {
        text: `Bad @{project_adhoc and @${roomMsgId}/extra, good @{note_company} and @project_adhoc.`,
        expectedTitles: ["Open note: note_company", "Open project: project_adhoc"],
      },
    ];

    for (const tc of validControls) {
      const { container } = render(
        <AppProvider>
          <MarkdownContent text={tc.text} />
        </AppProvider>,
      );
      const titles = Array.from(container.querySelectorAll("button.entity-link")).map((b) =>
        b.getAttribute("title"),
      );
      expect(titles, tc.text).toEqual(tc.expectedTitles);
      cleanup();
    }
  });
});
