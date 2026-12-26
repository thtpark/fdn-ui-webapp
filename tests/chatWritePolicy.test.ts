// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FoundationLocalServer } from "../server/appServer";
import type { AgentCLIAdapter } from "../server/cliClient";
import { FounderChatService, type ChatTurnPlan } from "../server/founderChatEngine";
import type {
  ChatConversation,
  CLIFailure,
  CLIResponse,
  IdentityBinding,
  JSONObject,
  Mutation,
  ObservationEvent,
  ProposalRecord,
  ReadQuery,
} from "../shared/types";

const FOUNDER_ID = "agent_11111111111111111111111111111111";
const DELEGATE_ID = "agent_22222222222222222222222222222222";
const PROJECT_ID = "project_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

interface ActorState {
  id: string;
  name: string;
  mode: "ai" | "manual";
  revision: number;
  founder: boolean;
  active: boolean;
}

class StubCLIAdapter implements AgentCLIAdapter {
  public actor: ActorState;
  public binding: IdentityBinding;
  public queries: ReadQuery[] = [];
  public mutations: Array<{ mutation: Mutation; operationId: string }> = [];
  public onStatusQuery?: () => void;
  public onMutate?: (
    mutation: Mutation,
    operationId: string,
  ) => Promise<CLIResponse> | CLIResponse;
  private listeners = new Set<(event: ObservationEvent) => void>();

  constructor(actor: ActorState, instanceId = "inst_chat_policy_test") {
    this.actor = { ...actor };
    this.binding = {
      instance_id: instanceId,
      agent_id: actor.id,
      device_id: `dev_${actor.id.slice(-8)}`,
      generation: 1,
    };
  }

  public async query(q: ReadQuery): Promise<CLIResponse> {
    this.queries.push(q);
    switch (q.kind) {
      case "version":
        return { data: { api_version: 2, schema_version: 2, version: "0.3.87" }, warnings: [] };
      case "help":
        return { data: { commands: ["task", "agent", "status"] }, warnings: [] };
      case "identity":
        return { data: this.binding as unknown as JSONObject, warnings: [] };
      case "status": {
        this.onStatusQuery?.();
        return {
          data: {
            agent: {
              id: this.actor.id,
              name: this.actor.name,
              mode: this.actor.mode,
              revision: this.actor.revision,
              founder: this.actor.founder,
              active: this.actor.active,
            },
          },
          warnings: [],
        };
      }
      case "tasks":
        return { data: { items: [{ id: "task_0001", title: "Disposable task" }] }, warnings: [] };
      case "agents":
        return { data: { items: [{ id: this.actor.id, name: this.actor.name }] }, warnings: [] };
      default:
        return { data: { items: [] }, warnings: [] };
    }
  }

  public async mutate(mutation: Mutation, operationId: string): Promise<CLIResponse> {
    this.mutations.push({ mutation, operationId });
    if (this.onMutate) {
      return await this.onMutate(mutation, operationId);
    }
    if (mutation.kind === "mode" && mutation.target === this.actor.id) {
      this.actor.mode = mutation.body?.mode === "ai" ? "ai" : "manual";
      this.actor.revision += 1;
    }
    return {
      data: { id: `res_${operationId}`, kind: mutation.kind },
      operation_id: operationId,
      warnings: [],
    };
  }

  public async setSubscriptions(): Promise<void> {}

  public onObservation(listener: (event: ObservationEvent) => void): () => void {
    this.listeners.add(listener);
    listener({ type: "connection", live: true });
    return () => this.listeners.delete(listener);
  }

  public async close(): Promise<void> {
    this.listeners.clear();
  }
}

async function waitForCondition<T>(
  check: () => Promise<T | undefined | false>,
  timeoutMs = 5000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("Timed out waiting for condition.");
}

function readProposalFile(storeRoot: string, opId: string): ProposalRecord | null {
  const safeId = opId.replace(/[^A-Za-z0-9._-]/g, "_");
  const filePath = path.join(storeRoot, "proposals", `proposal_${safeId}.json`);
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, "utf8")) as ProposalRecord;
}

describe("Founder Chat write policy, confirmation authority, and durable proposal tracking", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  async function startServer(options: {
    actor?: ActorState;
    planner?: (prompt: string) => ChatTurnPlan;
    connectOnStart?: boolean;
  }) {
    const storeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "fdn-chat-policy-store-"));
    let activeAdapter: StubCLIAdapter | null = null;
    const defaultActor: ActorState = options.actor ?? {
      id: FOUNDER_ID,
      name: "SimFounder",
      mode: "manual",
      revision: 1,
      founder: true,
      active: true,
    };

    const chatService = options.planner
      ? new FounderChatService({
          planner: ({ prompt }) => options.planner!(prompt),
        })
      : new FounderChatService();

    const server = new FoundationLocalServer({
      port: 0,
      storeRoot,
      chatService,
      createCliAdapter: () => {
        activeAdapter = new StubCLIAdapter(defaultActor);
        return activeAdapter;
      },
    });
    const bound = await server.start();
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(storeRoot, { recursive: true, force: true });
    });

    if (options.connectOnStart !== false) {
      await server.connect({
        preview: false,
        settings: { executable: "/usr/bin/agent-cli", configuration: "/tmp/disposable.json" },
      });
    }

    async function get<T>(route: string): Promise<{ status: number; data: T }> {
      const res = await fetch(`${bound.url}${route}`);
      return { status: res.status, data: (await res.json()) as T };
    }

    async function post<T>(route: string, body: unknown): Promise<{ status: number; data: T }> {
      const res = await fetch(`${bound.url}${route}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: (await res.json()) as T };
    }

    async function del<T>(route: string): Promise<{ status: number; data: T }> {
      const res = await fetch(`${bound.url}${route}`, { method: "DELETE" });
      return { status: res.status, data: (await res.json()) as T };
    }

    async function getChat(chatId: string): Promise<ChatConversation | undefined> {
      const res = await get<{ ok: boolean; items: ChatConversation[] }>("/api/chat/conversations");
      return res.data.items.find((c) => c.id === chatId);
    }

    async function getProposals(): Promise<ProposalRecord[]> {
      const res = await get<{ ok: boolean; items: ProposalRecord[] }>("/api/proposals");
      return res.data.items;
    }

    return {
      server,
      storeRoot,
      baseUrl: bound.url,
      getAdapter: () => activeAdapter!,
      setNextActor: (next: ActorState) => {
        Object.assign(defaultActor, next);
      },
      get,
      post,
      del,
      getChat,
      getProposals,
    };
  }

  it("rejects non-Founder and disconnected confirmation requests with HTTP 403 and zero write dispatches", async () => {
    // Disconnected server
    const disconnected = await startServer({ connectOnStart: false });
    const discConfirm = await disconnected.post<{ ok: boolean; error: CLIFailure }>(
      "/api/chat/confirm",
      { confirmationId: "confirm_missing", approved: true },
    );
    expect(discConfirm.status).toBe(403);
    expect(discConfirm.data.ok).toBe(false);
    expect(discConfirm.data.error.code).toBe("permission-denied");

    // Non-Founder connected (even in manual mode)
    const nonFounder = await startServer({
      actor: {
        id: DELEGATE_ID,
        name: "SimDelegate",
        mode: "manual",
        revision: 1,
        founder: false,
        active: true,
      },
    });
    const confirmTrue = await nonFounder.post<{ ok: boolean; error: CLIFailure }>(
      "/api/chat/confirm",
      { confirmationId: "confirm_any", approved: true },
    );
    expect(confirmTrue.status).toBe(403);
    expect(confirmTrue.data.ok).toBe(false);
    expect(confirmTrue.data.error.code).toBe("permission-denied");

    const confirmFalse = await nonFounder.post<{ ok: boolean; error: CLIFailure }>(
      "/api/chat/confirm",
      { confirmationId: "confirm_any", approved: false },
    );
    expect(confirmFalse.status).toBe(403);
    expect(confirmFalse.data.error.code).toBe("permission-denied");

    const createChat = await nonFounder.post<{ ok: boolean; error: CLIFailure }>(
      "/api/chat/conversations",
      { provider: "local", model: "stub" },
    );
    expect(createChat.status).toBe(403);

    const sendChat = await nonFounder.post<{ ok: boolean; error: CLIFailure }>("/api/chat/send", {
      conversationId: "chat_denied",
      prompt: "Create task: Should not run",
      provider: "local",
      model: "stub",
    });
    expect(sendChat.status).toBe(403);

    const delChat = await nonFounder.del<{ ok: boolean; error: CLIFailure }>(
      "/api/chat/conversations/chat_denied",
    );
    expect(delChat.status).toBe(403);

    expect(nonFounder.getAdapter().mutations).toHaveLength(0);
    expect(await nonFounder.getProposals()).toHaveLength(0);
  });

  it("blocks automatic and confirmed Manual-only mutations in AI mode while preserving allowed reads and AI-allowed controls", async () => {
    const ctx = await startServer({
      actor: {
        id: FOUNDER_ID,
        name: "SimFounder",
        mode: "ai",
        revision: 2,
        founder: true,
        active: true,
      },
      planner: (prompt) => {
        if (prompt === "read-only") {
          return {
            actions: [
              { type: "read", summary: "List tasks", query: { kind: "tasks", limit: 20 } },
              { type: "read", summary: "List agents", query: { kind: "agents" } },
            ],
            reply: "Reads completed.",
          };
        }
        if (prompt === "auto-write") {
          return {
            actions: [
              {
                type: "mutate",
                summary: "Create task",
                mutation: {
                  kind: "taskCreate",
                  body: {
                    title: "Blocked in AI mode",
                    project_id: PROJECT_ID,
                    description: "Disposable",
                    acceptance_criteria: "None",
                  },
                },
              },
            ],
            reply: "Optimistic create reply that should not appear on denial.",
          };
        }
        if (prompt === "confirm-write") {
          return {
            actions: [
              { type: "read", summary: "Inspect tasks", query: { kind: "tasks", limit: 10 } },
              {
                type: "mutate",
                summary: "Reset delegate usage",
                mutation: {
                  kind: "usageReset",
                  target: DELEGATE_ID,
                  body: { reason: "Reset in AI mode" },
                },
              },
            ],
            reply: "Optimistic reset reply that should not appear on denial.",
          };
        }
        return {
          actions: [
            {
              type: "mutate",
              summary: "Pause self to Manual mode",
              mutation: {
                kind: "mode",
                target: FOUNDER_ID,
                body: { mode: "manual", reason: "Switch to manual" },
              },
            },
          ],
          reply: "Switched to Manual mode.",
        };
      },
    });

    const created = await ctx.post<{ ok: boolean; conversation: ChatConversation }>(
      "/api/chat/conversations",
      { provider: "local", model: "stub" },
    );
    expect(created.status).toBe(200);
    const chatId = created.data.conversation.id;

    // 1. Allowed reads succeed in AI mode
    const readSend = await ctx.post<{ ok: boolean }>("/api/chat/send", {
      conversationId: chatId,
      prompt: "read-only",
      provider: "local",
      model: "stub",
    });
    expect(readSend.status).toBe(202);
    const afterRead = await waitForCondition(async () => {
      const c = await ctx.getChat(chatId);
      const t = c?.turns[0];
      return t && t.state !== "running" ? t : undefined;
    });
    expect(afterRead.state).toBe("completed");
    expect(afterRead.actions.map((a) => a.state)).toEqual(["completed", "completed"]);
    expect(ctx.getAdapter().queries.some((q) => q.kind === "tasks")).toBe(true);
    expect(ctx.getAdapter().queries.some((q) => q.kind === "agents")).toBe(true);
    expect(ctx.getAdapter().mutations).toHaveLength(0);

    // 2. Automatic Manual-only mutation is denied with 0 dispatches and 0 proposals
    const autoSend = await ctx.post<{ ok: boolean }>("/api/chat/send", {
      conversationId: chatId,
      prompt: "auto-write",
      provider: "local",
      model: "stub",
    });
    expect(autoSend.status).toBe(202);
    const afterAuto = await waitForCondition(async () => {
      const c = await ctx.getChat(chatId);
      const t = c?.turns[1];
      return t && t.state !== "running" ? t : undefined;
    });
    expect(afterAuto.state).toBe("completed");
    expect(afterAuto.actions[0].state).toBe("denied");
    expect(afterAuto.actions[0].operationId).toBeUndefined();
    expect(afterAuto.actions[0].detail).toMatch(/Manual mode/i);
    expect(afterAuto.reply).not.toContain("Optimistic create reply");
    expect(ctx.getAdapter().mutations).toHaveLength(0);
    expect(await ctx.getProposals()).toHaveLength(0);

    // 3. Confirmed Manual-only mutation preserves preceding read, denies write with 0 dispatches/proposals
    const confirmSend = await ctx.post<{ ok: boolean }>("/api/chat/send", {
      conversationId: chatId,
      prompt: "confirm-write",
      provider: "local",
      model: "stub",
    });
    expect(confirmSend.status).toBe(202);
    const afterConfirm = await waitForCondition(async () => {
      const c = await ctx.getChat(chatId);
      const t = c?.turns[2];
      return t && t.state !== "running" ? t : undefined;
    });
    expect(afterConfirm.pendingConfirmation).toBeUndefined();
    expect(afterConfirm.actions[0].state).toBe("completed");
    expect(afterConfirm.actions[1].state).toBe("denied");
    expect(afterConfirm.actions[1].operationId).toBeUndefined();
    expect(afterConfirm.actions[1].detail).toMatch(/Manual mode/i);
    expect(afterConfirm.reply).not.toContain("Optimistic reset reply");
    expect(ctx.getAdapter().mutations).toHaveLength(0);
    expect(await ctx.getProposals()).toHaveLength(0);

    // 4. AI-mode-allowed mutation (pause to Manual) executes and records proposal
    const modeSend = await ctx.post<{ ok: boolean }>("/api/chat/send", {
      conversationId: chatId,
      prompt: "pause-to-manual",
      provider: "local",
      model: "stub",
    });
    expect(modeSend.status).toBe(202);
    const afterMode = await waitForCondition(async () => {
      const c = await ctx.getChat(chatId);
      const t = c?.turns[3];
      return t && t.state !== "running" ? t : undefined;
    });
    expect(afterMode.actions[0].state).toBe("completed");
    expect(afterMode.actions[0].operationId).toMatch(/^ui_/);
    expect(ctx.getAdapter().mutations).toHaveLength(1);
    const proposals = await ctx.getProposals();
    expect(proposals).toHaveLength(1);
    expect(proposals[0].id).toBe(afterMode.actions[0].operationId);
    expect(proposals[0].state).toBe("accepted");
  });

  it("blocks write dispatch when authority changes before confirmation (403), when mode changes to AI before confirmation, on TOCTOU race, and on Founder denial", async () => {
    const planReset = (): ChatTurnPlan => ({
      actions: [
        { type: "read", summary: "Inspect tasks", query: { kind: "tasks", limit: 5 } },
        {
          type: "mutate",
          summary: "Reset delegate usage",
          mutation: {
            kind: "usageReset",
            target: DELEGATE_ID,
            body: { reason: "Test confirmation boundary" },
          },
        },
      ],
      reply: "Should not be emitted when denied.",
    });

    // A. Authority changes from Founder -> non-Founder before confirmation
    {
      const ctx = await startServer({ planner: planReset });
      const chat = (
        await ctx.post<{ ok: boolean; conversation: ChatConversation }>("/api/chat/conversations", {})
      ).data.conversation;
      await ctx.post("/api/chat/send", {
        conversationId: chat.id,
        prompt: "reset",
        provider: "local",
        model: "stub",
      });
      const pending = await waitForCondition(async () => {
        const c = await ctx.getChat(chat.id);
        return c?.turns[0]?.pendingConfirmation;
      });

      // Authority revoked before confirmation
      ctx.getAdapter().actor.founder = false;
      ctx.getAdapter().actor.revision += 1;

      const confirmRes = await ctx.post<{ ok: boolean; error: CLIFailure }>("/api/chat/confirm", {
        confirmationId: pending.id,
        approved: true,
      });
      expect(confirmRes.status).toBe(403);
      expect(confirmRes.data.ok).toBe(false);
      expect(confirmRes.data.error.code).toBe("permission-denied");
      expect(ctx.getAdapter().mutations).toHaveLength(0);
      expect(await ctx.getProposals()).toHaveLength(0);
    }

    // B. Mode changes from Manual -> AI before confirmation
    {
      const ctx = await startServer({ planner: planReset });
      const chat = (
        await ctx.post<{ ok: boolean; conversation: ChatConversation }>("/api/chat/conversations", {})
      ).data.conversation;
      await ctx.post("/api/chat/send", {
        conversationId: chat.id,
        prompt: "reset",
        provider: "local",
        model: "stub",
      });
      const pending = await waitForCondition(async () => {
        const c = await ctx.getChat(chat.id);
        return c?.turns[0]?.pendingConfirmation;
      });

      // Switch to AI mode before Founder confirms
      ctx.getAdapter().actor.mode = "ai";
      ctx.getAdapter().actor.revision += 1;

      const confirmRes = await ctx.post<{ ok: boolean; error: CLIFailure }>("/api/chat/confirm", {
        confirmationId: pending.id,
        approved: true,
      });
      expect(confirmRes.status).toBe(403);
      expect(confirmRes.data.error.code).toBe("permission-denied");
      expect(confirmRes.data.error.message).toMatch(/Manual mode/i);

      const settled = await waitForCondition(async () => {
        const c = await ctx.getChat(chat.id);
        const t = c?.turns[0];
        return t && t.state !== "running" ? t : undefined;
      });
      expect(settled.pendingConfirmation).toBeUndefined();
      expect(settled.actions[0].state).toBe("completed");
      expect(settled.actions[1].state).toBe("denied");
      expect(settled.actions[1].operationId).toBeUndefined();
      expect(ctx.getAdapter().mutations).toHaveLength(0);
      expect(await ctx.getProposals()).toHaveLength(0);
    }

    // C. TOCTOU race: mode changes AFTER /api/chat/confirm passes, caught by execution-time recheck
    {
      const ctx = await startServer({ planner: planReset });
      const chat = (
        await ctx.post<{ ok: boolean; conversation: ChatConversation }>("/api/chat/conversations", {})
      ).data.conversation;
      await ctx.post("/api/chat/send", {
        conversationId: chat.id,
        prompt: "reset",
        provider: "local",
        model: "stub",
      });
      const pending = await waitForCondition(async () => {
        const c = await ctx.getChat(chat.id);
        return c?.turns[0]?.pendingConfirmation;
      });

      // Allow the /api/chat/confirm status check to see Manual, then flip to AI before execution recheck
      let statusChecksAfterConfirm = 0;
      ctx.getAdapter().onStatusQuery = () => {
        statusChecksAfterConfirm += 1;
        if (statusChecksAfterConfirm >= 2) {
          ctx.getAdapter().actor.mode = "ai";
          ctx.getAdapter().actor.revision += 1;
        }
      };

      const confirmRes = await ctx.post<{ ok: boolean }>("/api/chat/confirm", {
        confirmationId: pending.id,
        approved: true,
      });
      expect(confirmRes.status).toBe(200);
      expect(confirmRes.data.ok).toBe(true);

      const settled = await waitForCondition(async () => {
        const c = await ctx.getChat(chat.id);
        const t = c?.turns[0];
        return t && t.state !== "running" ? t : undefined;
      });
      expect(settled.actions[1].state).toBe("denied");
      expect(settled.actions[1].detail).toMatch(/Manual mode/i);
      expect(ctx.getAdapter().mutations).toHaveLength(0);
      expect(await ctx.getProposals()).toHaveLength(0);
    }

    // D. Reconnect as non-Founder while confirmation pending -> cancelled & 403
    {
      const ctx = await startServer({ planner: planReset });
      const oldAdapter = ctx.getAdapter();
      const chat = (
        await ctx.post<{ ok: boolean; conversation: ChatConversation }>("/api/chat/conversations", {})
      ).data.conversation;
      await ctx.post("/api/chat/send", {
        conversationId: chat.id,
        prompt: "reset",
        provider: "local",
        model: "stub",
      });
      const pending = await waitForCondition(async () => {
        const c = await ctx.getChat(chat.id);
        return c?.turns[0]?.pendingConfirmation;
      });

      ctx.setNextActor({
        id: DELEGATE_ID,
        name: "SimDelegate",
        mode: "manual",
        revision: 1,
        founder: false,
        active: true,
      });
      await ctx.server.connect({
        preview: false,
        settings: { executable: "/usr/bin/agent-cli", configuration: "/tmp/delegate.json" },
      });

      const confirmRes = await ctx.post<{ ok: boolean; error: CLIFailure }>("/api/chat/confirm", {
        confirmationId: pending.id,
        approved: true,
      });
      expect(confirmRes.status).toBe(403);
      expect(oldAdapter.mutations).toHaveLength(0);
      expect(ctx.getAdapter().mutations).toHaveLength(0);
    }

    // E. Founder explicitly denies pending confirmation -> no write dispatch
    {
      const ctx = await startServer({ planner: planReset });
      const chat = (
        await ctx.post<{ ok: boolean; conversation: ChatConversation }>("/api/chat/conversations", {})
      ).data.conversation;
      await ctx.post("/api/chat/send", {
        conversationId: chat.id,
        prompt: "reset",
        provider: "local",
        model: "stub",
      });
      const pending = await waitForCondition(async () => {
        const c = await ctx.getChat(chat.id);
        return c?.turns[0]?.pendingConfirmation;
      });

      const denyRes = await ctx.post<{ ok: boolean }>("/api/chat/confirm", {
        confirmationId: pending.id,
        approved: false,
      });
      expect(denyRes.status).toBe(200);
      expect(denyRes.data.ok).toBe(true);

      const settled = await waitForCondition(async () => {
        const c = await ctx.getChat(chat.id);
        const t = c?.turns[0];
        return t && t.state !== "running" ? t : undefined;
      });
      expect(settled.pendingConfirmation).toBeUndefined();
      expect(settled.actions[0].state).toBe("completed");
      expect(settled.actions[1].state).toBe("denied");
      expect(settled.actions[1].result).toBe("Denied by Founder.");
      expect(settled.actions[1].operationId).toBeUndefined();
      expect(ctx.getAdapter().mutations).toHaveLength(0);
      expect(await ctx.getProposals()).toHaveLength(0);
    }
  });

  it("records exact operation before dispatch and retains accepted, rejected, and uncertain outcomes without duplicate execution for automatic actions", async () => {
    const preDispatchStates: Array<{ opId: string; state: string; kind: string }> = [];
    let modeOutcome: "accepted" | "rejected" | "uncertain" = "accepted";

    const ctx = await startServer({
      planner: (prompt) => ({
        actions: [
          {
            type: "mutate",
            summary: `Create task (${prompt})`,
            mutation: {
              kind: "taskCreate",
              body: {
                title: prompt,
                project_id: PROJECT_ID,
                description: "Automatic chat write",
                acceptance_criteria: "Proposal recorded",
              },
            },
          },
        ],
        reply: `Created ${prompt}.`,
      }),
    });

    ctx.getAdapter().onMutate = async (mutation, operationId) => {
      const persistedBeforeDispatch = readProposalFile(ctx.storeRoot, operationId);
      expect(persistedBeforeDispatch).not.toBeNull();
      expect(persistedBeforeDispatch!.id).toBe(operationId);
      expect(persistedBeforeDispatch!.state).toBe("sending");
      expect(persistedBeforeDispatch!.mutation).toEqual(mutation);
      preDispatchStates.push({
        opId: operationId,
        state: persistedBeforeDispatch!.state,
        kind: persistedBeforeDispatch!.mutation.kind,
      });

      if (modeOutcome === "rejected") {
        throw {
          code: "invalid",
          message: "Missing required acceptance criteria.",
          retryable: false,
        } satisfies CLIFailure;
      }
      if (modeOutcome === "uncertain") {
        throw {
          code: "unavailable",
          message: "Transport interrupted while awaiting response.",
          retryable: true,
        } satisfies CLIFailure;
      }
      return { data: { id: "task_created_auto" }, operation_id: operationId, warnings: [] };
    };

    const chat = (
      await ctx.post<{ ok: boolean; conversation: ChatConversation }>("/api/chat/conversations", {})
    ).data.conversation;

    // 1. Accepted
    modeOutcome = "accepted";
    await ctx.post("/api/chat/send", {
      conversationId: chat.id,
      prompt: "auto-accepted",
      provider: "local",
      model: "stub",
    });
    const turnAccepted = await waitForCondition(async () => {
      const c = await ctx.getChat(chat.id);
      const t = c?.turns[0];
      return t && t.state !== "running" ? t : undefined;
    });
    expect(turnAccepted.actions[0].state).toBe("completed");
    expect(turnAccepted.actions[0].operationId).toMatch(/^ui_/);

    // 2. Rejected
    modeOutcome = "rejected";
    await ctx.post("/api/chat/send", {
      conversationId: chat.id,
      prompt: "auto-rejected",
      provider: "local",
      model: "stub",
    });
    const turnRejected = await waitForCondition(async () => {
      const c = await ctx.getChat(chat.id);
      const t = c?.turns[1];
      return t && t.state !== "running" ? t : undefined;
    });
    expect(turnRejected.state).toBe("completed");
    expect(turnRejected.error).toBeUndefined();
    expect(turnRejected.actions[0].state).toBe("failed");
    expect(turnRejected.actions[0].operationId).toMatch(/^ui_/);
    expect(turnRejected.actions[0].result).toContain("Missing required acceptance criteria.");
    expect(turnRejected.reply).not.toContain("[object Object]");
    expect(turnRejected.reply).not.toContain("Created auto-rejected.");

    // 3. Uncertain
    modeOutcome = "uncertain";
    await ctx.post("/api/chat/send", {
      conversationId: chat.id,
      prompt: "auto-uncertain",
      provider: "local",
      model: "stub",
    });
    const turnUncertain = await waitForCondition(async () => {
      const c = await ctx.getChat(chat.id);
      const t = c?.turns[2];
      return t && t.state !== "running" ? t : undefined;
    });
    expect(turnUncertain.actions[0].state).toBe("uncertain");
    expect(turnUncertain.actions[0].operationId).toMatch(/^ui_/);
    expect(turnUncertain.actions[0].result).toContain("Transport interrupted");

    // Verify exact pre-dispatch recording, zero duplicate executions, and retained outcomes
    expect(preDispatchStates).toHaveLength(3);
    expect(preDispatchStates.every((p) => p.state === "sending")).toBe(true);
    expect(ctx.getAdapter().mutations).toHaveLength(3);

    const proposals = await ctx.getProposals();
    expect(proposals).toHaveLength(3);
    const byId = new Map(proposals.map((p) => [p.id, p]));
    expect(byId.get(turnAccepted.actions[0].operationId!)?.state).toBe("accepted");
    expect(byId.get(turnRejected.actions[0].operationId!)?.state).toBe("rejected");
    expect(byId.get(turnRejected.actions[0].operationId!)?.failure?.code).toBe("invalid");
    expect(byId.get(turnUncertain.actions[0].operationId!)?.state).toBe("uncertain");
    expect(byId.get(turnUncertain.actions[0].operationId!)?.failure?.code).toBe("unavailable");

    const conn = await ctx.get<{ ok: boolean; snapshot: { unresolvedCount: number } }>("/api/connection");
    expect(conn.data.snapshot.unresolvedCount).toBe(1);
  });

  it("records exact operation before dispatch and retains accepted, rejected, and uncertain outcomes without duplicate execution for confirmed actions", async () => {
    let outcomeMode: "accepted" | "rejected" | "uncertain" = "accepted";
    const observedSendingBeforeDispatch: string[] = [];

    const ctx = await startServer({
      planner: (prompt) => ({
        actions: [
          {
            type: "mutate",
            summary: `Reset usage (${prompt})`,
            mutation: {
              kind: "usageReset",
              target: DELEGATE_ID,
              body: { reason: `Confirmed ${prompt}` },
            },
          },
        ],
        reply: `Reset ${prompt} completed.`,
      }),
    });

    ctx.getAdapter().onMutate = async (mutation, operationId) => {
      const persisted = readProposalFile(ctx.storeRoot, operationId);
      expect(persisted).not.toBeNull();
      expect(persisted!.state).toBe("sending");
      expect(persisted!.mutation).toEqual(mutation);
      observedSendingBeforeDispatch.push(operationId);

      // Small delay to ensure concurrent duplicate confirms race against in-flight execution
      await new Promise((r) => setTimeout(r, 25));

      if (outcomeMode === "rejected") {
        throw { code: "conflict", message: "Stale usage revision.", retryable: false } satisfies CLIFailure;
      }
      if (outcomeMode === "uncertain") {
        throw { code: "transport", message: "CLI stream closed unexpectedly.", retryable: true } satisfies CLIFailure;
      }
      return { data: { reset: true }, operation_id: operationId, warnings: [] };
    };

    const chat = (
      await ctx.post<{ ok: boolean; conversation: ChatConversation }>("/api/chat/conversations", {})
    ).data.conversation;

    // 1. Confirmed + Accepted + concurrent duplicate confirmation calls -> single execution
    outcomeMode = "accepted";
    await ctx.post("/api/chat/send", {
      conversationId: chat.id,
      prompt: "confirm-accepted",
      provider: "local",
      model: "stub",
    });
    const pending1 = await waitForCondition(async () => (await ctx.getChat(chat.id))?.turns[0]?.pendingConfirmation);
    const [dupA, dupB] = await Promise.all([
      ctx.post<{ ok: boolean }>("/api/chat/confirm", { confirmationId: pending1.id, approved: true }),
      ctx.post<{ ok: boolean }>("/api/chat/confirm", { confirmationId: pending1.id, approved: true }),
    ]);
    const dupC = await ctx.post<{ ok: boolean }>("/api/chat/confirm", {
      confirmationId: pending1.id,
      approved: true,
    });
    expect([dupA.data.ok, dupB.data.ok, dupC.data.ok].filter(Boolean)).toHaveLength(1);

    const turn1 = await waitForCondition(async () => {
      const t = (await ctx.getChat(chat.id))?.turns[0];
      return t && t.state !== "running" ? t : undefined;
    });
    expect(turn1.actions[0].state).toBe("completed");
    expect(turn1.actions[0].operationId).toMatch(/^ui_/);

    // 2. Confirmed + Rejected
    outcomeMode = "rejected";
    await ctx.post("/api/chat/send", {
      conversationId: chat.id,
      prompt: "confirm-rejected",
      provider: "local",
      model: "stub",
    });
    const pending2 = await waitForCondition(async () => (await ctx.getChat(chat.id))?.turns[1]?.pendingConfirmation);
    const conf2 = await ctx.post<{ ok: boolean }>("/api/chat/confirm", {
      confirmationId: pending2.id,
      approved: true,
    });
    expect(conf2.status).toBe(200);
    expect(conf2.data.ok).toBe(true);
    const turn2 = await waitForCondition(async () => {
      const t = (await ctx.getChat(chat.id))?.turns[1];
      return t && t.state !== "running" ? t : undefined;
    });
    expect(turn2.actions[0].state).toBe("failed");
    expect(turn2.actions[0].operationId).toMatch(/^ui_/);
    expect(turn2.actions[0].result).toContain("Stale usage revision.");

    // 3. Confirmed + Uncertain
    outcomeMode = "uncertain";
    await ctx.post("/api/chat/send", {
      conversationId: chat.id,
      prompt: "confirm-uncertain",
      provider: "local",
      model: "stub",
    });
    const pending3 = await waitForCondition(async () => (await ctx.getChat(chat.id))?.turns[2]?.pendingConfirmation);
    const conf3 = await ctx.post<{ ok: boolean }>("/api/chat/confirm", {
      confirmationId: pending3.id,
      approved: true,
    });
    expect(conf3.status).toBe(200);
    expect(conf3.data.ok).toBe(true);
    const turn3 = await waitForCondition(async () => {
      const t = (await ctx.getChat(chat.id))?.turns[2];
      return t && t.state !== "running" ? t : undefined;
    });
    expect(turn3.actions[0].state).toBe("uncertain");
    expect(turn3.actions[0].operationId).toMatch(/^ui_/);

    expect(observedSendingBeforeDispatch).toHaveLength(3);
    expect(ctx.getAdapter().mutations).toHaveLength(3);

    const proposals = await ctx.getProposals();
    expect(proposals).toHaveLength(3);
    const byId = new Map(proposals.map((p) => [p.id, p]));
    expect(byId.get(turn1.actions[0].operationId!)?.state).toBe("accepted");
    expect(byId.get(turn2.actions[0].operationId!)?.state).toBe("rejected");
    expect(byId.get(turn3.actions[0].operationId!)?.state).toBe("uncertain");

    const conn = await ctx.get<{ ok: boolean; snapshot: { unresolvedCount: number } }>("/api/connection");
    expect(conn.data.snapshot.unresolvedCount).toBe(1);
  });

  it("enforces exact operation IDs and Manual-mode policy end-to-end with a real LocalCLIAdapter disposable executable", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fdn-chat-localcli-"));
    const storeRoot = path.join(tmpDir, "store");
    const stateFile = path.join(tmpDir, "state.json");
    const logFile = path.join(tmpDir, "mutations.jsonl");
    const fakeCliPath = path.join(tmpDir, "fake-agent-cli");

    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        agent: {
          id: FOUNDER_ID,
          name: "SimFounder",
          mode: "manual",
          revision: 1,
          founder: true,
          active: true,
        },
        mutateBehavior: "accepted",
      }),
    );

    const fakeCliScript = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const statePath = ${JSON.stringify(stateFile)};
const logPath = ${JSON.stringify(logFile)};
let opId = null;
const clean = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--json" || args[i] === "--non-interactive") continue;
  if (args[i] === "--timeout" || args[i] === "--config" || args[i] === "--expected-rev") { i++; continue; }
  if (args[i] === "--operation-id") { opId = args[++i]; continue; }
  clean.push(args[i]);
}
const readState = () => JSON.parse(fs.readFileSync(statePath, "utf8"));
if (clean[0] === "observe") {
  process.stdout.write(JSON.stringify({ protocol: 1, type: "ready", data: { api_version: 2, schema_version: 2 } }) + "\\n");
  let buf = "";
  process.stdin.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl = buf.indexOf("\\n");
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) {
        const req = JSON.parse(line);
        if (req.op === "get") {
          const st = readState();
          let data = { items: [] };
          if (req.query.kind === "version") data = { api_version: 2, schema_version: 2 };
          else if (req.query.kind === "help") data = { commands: ["task", "agent"] };
          else if (req.query.kind === "identity") data = { instance_id: "inst_local", agent_id: st.agent.id, device_id: "dev_1", generation: 1 };
          else if (req.query.kind === "status") data = { agent: st.agent };
          else if (req.query.kind === "tasks") data = { items: [{ id: "task_1", title: "Live fixture task" }] };
          process.stdout.write(JSON.stringify({ protocol: 1, type: "result", id: req.id, data }) + "\\n");
        } else if (req.op === "subscribe") {
          process.stdout.write(JSON.stringify({ protocol: 1, type: "result", id: req.id, data: { ok: true } }) + "\\n");
        }
      }
      nl = buf.indexOf("\\n");
    }
  });
  return;
}
const st = readState();
if (clean[0] === "--version") {
  process.stdout.write(JSON.stringify({ ok: true, data: { api_version: 2, schema_version: 2 }, warnings: [] }));
  process.exit(0);
}
if (clean[0] === "help") {
  process.stdout.write(JSON.stringify({ ok: true, data: { commands: ["task", "agent"] }, warnings: [] }));
  process.exit(0);
}
if (clean[0] === "agent" && clean[1] === "identity") {
  process.stdout.write(JSON.stringify({ ok: true, data: { instance_id: "inst_local", agent_id: st.agent.id, device_id: "dev_1", generation: 1 }, warnings: [] }));
  process.exit(0);
}
if (clean[0] === "status") {
  process.stdout.write(JSON.stringify({ ok: true, data: { agent: st.agent }, warnings: [] }));
  process.exit(0);
}
let stdinText = "";
process.stdin.on("data", (c) => { stdinText += c.toString("utf8"); });
process.stdin.on("end", () => {
  fs.appendFileSync(logPath, JSON.stringify({ args: clean, opId, stdin: stdinText }) + "\\n");
  if (st.mutateBehavior === "uncertain") {
    process.stdout.write(JSON.stringify({ ok: false, error: { code: "unavailable", message: "Backend link dropped.", retryable: true }, warnings: [] }));
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ ok: true, data: { ok: true }, operation_id: opId, warnings: [] }));
  process.exit(0);
});
`;
    fs.writeFileSync(fakeCliPath, fakeCliScript, { mode: 0o700 });

    const chatService = new FounderChatService({
      planner: (input) => {
        if (input.prompt === "create-auto") {
          return {
            actions: [
              {
                type: "mutate",
                summary: "Create fixture task",
                mutation: { kind: "taskCreate", body: { title: "CLI test task", project_id: PROJECT_ID } },
              },
            ],
            reply: "Task created.",
          };
        }
        return {
          actions: [
            {
              type: "mutate",
              summary: "Reset usage",
              mutation: { kind: "usageReset", target: DELEGATE_ID, body: { reason: "CLI test reset" } },
            },
          ],
          reply: "Usage reset.",
        };
      },
    });

    const server = new FoundationLocalServer({ port: 0, storeRoot, chatService });
    const bound = await server.start();
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    await server.connect({
      preview: false,
      settings: { executable: fakeCliPath, configuration: path.join(tmpDir, "config.json") },
    });

    const createRes = await fetch(`${bound.url}/api/chat/conversations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "local", model: "stub" }),
    });
    const chat = ((await createRes.json()) as { conversation: ChatConversation }).conversation;

    // 1. Automatic write in Manual mode -> CLI receives exact --operation-id matching PrivateStore proposal
    await fetch(`${bound.url}/api/chat/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        conversationId: chat.id,
        prompt: "create-auto",
        provider: "local",
        model: "stub",
      }),
    });
    const turn1 = await waitForCondition(async () => {
      const res = await fetch(`${bound.url}/api/chat/conversations`);
      const items = ((await res.json()) as { items: ChatConversation[] }).items;
      const t = items.find((c) => c.id === chat.id)?.turns[0];
      return t && t.state !== "running" ? t : undefined;
    });
    expect(turn1.actions[0].state).toBe("completed");
    const opId1 = turn1.actions[0].operationId!;
    expect(opId1).toMatch(/^ui_/);

    const loggedLines = fs
      .readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { args: string[]; opId: string });
    expect(loggedLines).toHaveLength(1);
    expect(loggedLines[0].opId).toBe(opId1);
    expect(loggedLines[0].args.slice(0, 2)).toEqual(["task", "create"]);

    const persisted1 = readProposalFile(storeRoot, opId1);
    expect(persisted1?.state).toBe("accepted");

    // 2. Switch CLI state to AI mode -> confirmed write blocked with zero additional CLI mutations
    const st = JSON.parse(fs.readFileSync(stateFile, "utf8")) as {
      agent: ActorState;
      mutateBehavior: string;
    };
    st.agent.mode = "ai";
    st.agent.revision = 2;
    fs.writeFileSync(stateFile, JSON.stringify(st));

    await fetch(`${bound.url}/api/chat/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        conversationId: chat.id,
        prompt: "confirm-reset",
        provider: "local",
        model: "stub",
      }),
    });
    const turn2 = await waitForCondition(async () => {
      const res = await fetch(`${bound.url}/api/chat/conversations`);
      const items = ((await res.json()) as { items: ChatConversation[] }).items;
      const t = items.find((c) => c.id === chat.id)?.turns[1];
      return t && t.state !== "running" ? t : undefined;
    });
    expect(turn2.actions[0].state).toBe("denied");
    expect(turn2.actions[0].detail).toMatch(/Manual mode/i);
    const loggedAfterAi = fs.readFileSync(logFile, "utf8").trim().split("\n");
    expect(loggedAfterAi).toHaveLength(1);
  });
});
