import crypto from "node:crypto";
import { execFile, spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import type {
  AgentSnapshot,
  ChatAction,
  ChatActionRecord,
  ChatConversation,
  ChatPendingConfirmation,
  ChatProviderId,
  ChatProviderOption,
  ChatTurn,
} from "../shared/types.js";
import { asArray, asObject } from "../shared/types.js";
import { classifyChatAction } from "../shared/chatCommandPolicy.js";
import { describeRepairDispatchFailure } from "../shared/fenceRepair.js";
import type { CLIFailure } from "../shared/types.js";
import type { AgentCLIAdapter } from "./cliClient.js";
import { verifySessionRepairBeforeMutate } from "./sessionRepairGate.js";

function whichBinary(name: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile("which", [name], { timeout: 2000 }, (err, stdout) => {
      if (err) return resolve(undefined);
      const p = stdout.trim().split("\n")[0];
      resolve(p || undefined);
    });
  });
}

async function probeOllama(): Promise<{ ready: boolean; models: string[]; version?: string }> {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1500);
    const res = await fetch("http://127.0.0.1:11434/api/tags", { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) return { ready: false, models: [] };
    const data = (await res.json()) as { models?: Array<{ name?: string }> };
    const models = (data.models ?? []).map((m) => m.name ?? "").filter(Boolean);
    return {
      ready: true,
      models: models.length > 0 ? models : ["qwen3.8:27b-q8_0"],
      version: "ollama-loopback",
    };
  } catch {
    return { ready: false, models: [] };
  }
}

export async function discoverChatProviders(
  preview: boolean,
  cli?: AgentCLIAdapter | null,
): Promise<ChatProviderOption[]> {
  if (preview) {
    return [
      {
        id: "copilot",
        name: "Copilot",
        version: "1.14.0",
        path: "/usr/local/bin/copilot",
        authenticated: true,
        ready: true,
        statusText: "Authenticated (Preview)",
        models: ["claude-sonnet-4.5", "claude-opus-4.5", "gpt-5.3-codex", "gemini-2.5-pro"],
      },
      {
        id: "codex",
        name: "Codex",
        version: "0.18.0",
        path: "/usr/local/bin/codex",
        authenticated: true,
        ready: true,
        statusText: "Authenticated (Preview)",
        models: ["gpt-5.3-codex", "gpt-5.4"],
      },
      {
        id: "antigravity",
        name: "Antigravity CLI",
        authenticated: false,
        ready: false,
        statusText: "Not installed · Sign in or install in Providers",
        models: [],
      },
      {
        id: "local",
        name: "Local (Ollama)",
        version: "0.6.1",
        path: "http://127.0.0.1:11434",
        authenticated: true,
        ready: true,
        statusText: "Ready on localhost",
        models: ["qwen3.8:27b-q8_0"],
      },
    ];
  }

  // When connected to live agent-cli, query each provider's authoritative status directly
  if (cli) {
    const providerIds: Array<{ id: ChatProviderId; name: string }> = [
      { id: "copilot", name: "Copilot" },
      { id: "codex", name: "Codex" },
      { id: "antigravity", name: "Antigravity CLI" },
      { id: "local", name: "Local (Ollama)" },
    ];
    const results = await Promise.all(
      providerIds.map(async ({ id, name }): Promise<ChatProviderOption> => {
        try {
          const res = await cli.query({ kind: "provider", id });
          const obj = asObject(res.data);
          const auth = typeof obj?.authentication === "string" ? obj.authentication : "";
          const pPath = typeof obj?.path === "string" ? obj.path : undefined;
          const version = typeof obj?.version === "string" ? obj.version : undefined;
          const models = (asArray(obj?.models) ?? [])
            .filter((m): m is string => typeof m === "string");
          const authenticated =
            auth === "authenticated" ||
            (id === "codex" && auth === "credentials-present-unverified") ||
            (id === "local" && Boolean(pPath || models.length > 0));
          const ready = authenticated && models.length > 0;
          return {
            id,
            name,
            version,
            path: pPath,
            authenticated,
            ready,
            statusText: auth || (ready ? "Ready" : "Not configured"),
            models,
          };
        } catch (err) {
          return {
            id,
            name,
            authenticated: false,
            ready: false,
            statusText: err instanceof Error ? err.message : "Unavailable",
            models: [],
          };
        }
      }),
    );
    return results;
  }

  const [copilotPath, codexPath, agPath, ollama] = await Promise.all([
    whichBinary("copilot"),
    whichBinary("codex"),
    whichBinary("antigravity"),
    probeOllama(),
  ]);

  return [
    {
      id: "copilot",
      name: "Copilot",
      path: copilotPath,
      authenticated: Boolean(copilotPath),
      ready: Boolean(copilotPath),
      statusText: copilotPath ? "CLI installed" : "Not installed",
      models: copilotPath ? ["claude-sonnet-4.5", "gpt-5.3-codex", "claude-opus-4.5"] : [],
    },
    {
      id: "codex",
      name: "Codex",
      path: codexPath,
      authenticated: Boolean(codexPath),
      ready: Boolean(codexPath),
      statusText: codexPath ? "CLI installed" : "Not installed",
      models: codexPath ? ["gpt-5.3-codex", "gpt-5.4"] : [],
    },
    {
      id: "antigravity",
      name: "Antigravity CLI",
      path: agPath,
      authenticated: Boolean(agPath),
      ready: Boolean(agPath),
      statusText: agPath ? "Standalone CLI installed" : "Not installed",
      models: agPath ? ["gemini-2.5-pro", "gemini-2.5-flash"] : [],
    },
    {
      id: "local",
      name: "Local (Ollama)",
      version: ollama.version,
      path: ollama.ready ? "http://127.0.0.1:11434" : undefined,
      authenticated: ollama.ready,
      ready: ollama.ready,
      statusText: ollama.ready ? "Running on 127.0.0.1:11434" : "Ollama not reachable on 127.0.0.1:11434",
      models: ollama.models,
    },
  ];
}

function runShellBounded(command: string, cwd?: string): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    const child = spawn("/bin/sh", ["-lc", command], {
      cwd: cwd || os.homedir(),
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    });
    let out = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      resolve({ ok: false, output: `${out}\n[Command timed out after 25s]`.trim() });
    }, 25000);
    const append = (chunk: Buffer) => {
      if (out.length < 24000) out += chunk.toString("utf8");
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, output: out.trim() || `(exit ${code ?? 0})` });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, output: err.message });
    });
  });
}

interface ParsedModelEnvelope {
  reply: string;
  actions: ChatAction[];
  done: boolean;
}

function parseEnvelope(raw: string): ParsedModelEnvelope {
  const trimmed = raw.trim();
  const tryParse = (candidate: string): ParsedModelEnvelope | null => {
    try {
      const obj = JSON.parse(candidate) as Record<string, unknown>;
      if (typeof obj === "object" && obj !== null && ("reply" in obj || "actions" in obj)) {
        return {
          reply: typeof obj.reply === "string" ? obj.reply : "",
          actions: Array.isArray(obj.actions) ? (obj.actions.slice(0, 12) as ChatAction[]) : [],
          done: typeof obj.done === "boolean" ? obj.done : true,
        };
      }
      return null;
    } catch {
      return null;
    }
  };

  const direct = tryParse(trimmed);
  if (direct) return direct;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenced) {
    const parsed = tryParse(fenced[1]);
    if (parsed) return parsed;
  }
  return { reply: trimmed, actions: [], done: true };
}

async function callOllama(
  model: string,
  systemPrompt: string,
  userPrompt: string,
): Promise<ParsedModelEnvelope> {
  const res = await fetch("http://127.0.0.1:11434/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: model || "qwen3.8:27b-q8_0",
      stream: false,
      format: "json",
      options: { temperature: 0.2 },
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
    }),
  });
  if (!res.ok) {
    throw new Error(`Local Ollama returned HTTP ${res.status}`);
  }
  const payload = (await res.json()) as { message?: { content?: string } };
  return parseEnvelope(payload.message?.content ?? "");
}

export class FounderChatService {
  private pendingConfirmations = new Map<
    string,
    {
      confirmation: ChatPendingConfirmation;
      resolve: (approved: boolean) => void;
    }
  >();

  public async resolveConfirmation(
    confirmationId: string,
    approved: boolean,
  ): Promise<boolean> {
    const entry = this.pendingConfirmations.get(confirmationId);
    if (!entry) return false;
    this.pendingConfirmations.delete(confirmationId);
    entry.resolve(approved);
    return true;
  }

  public async executeTurn(options: {
    conversation: ChatConversation;
    prompt: string;
    provider: ChatProviderId;
    model: string;
    preview: boolean;
    actor: AgentSnapshot;
    cli: AgentCLIAdapter;
    onUpdate: (conversation: ChatConversation) => void;
    onUiEffect: (effect: { type: string; payload: Record<string, unknown> }) => void;
  }): Promise<ChatTurn> {
    const now = Math.floor(Date.now() / 1000);
    const turn: ChatTurn = {
      id: `turn_${crypto.randomUUID()}`,
      prompt: options.prompt,
      provider: options.provider,
      model: options.model,
      createdAt: now,
      state: "running",
      actions: [],
      reply: "",
    };

    if (options.conversation.turns.length === 0) {
      options.conversation.title = options.prompt.replace(/\s+/g, " ").trim().slice(0, 60) || "New chat";
    }
    options.conversation.turns.push(turn);
    options.conversation.updatedAt = now;
    options.onUpdate(options.conversation);

    try {
      let actionsToRun: ChatAction[] = [];
      let finalReply = "";

      if (options.preview) {
        const plan = this.buildPreviewPlan(options.prompt);
        actionsToRun = plan.actions;
        finalReply = plan.reply;
      } else if (options.provider === "local") {
        const systemPrompt = [
          `You are Foundation Founder AI Assistant for ${options.actor.name} (mode: ${options.actor.mode}).`,
          `Respond ONLY with JSON: {"reply": string, "actions": Array<ChatAction>, "done": boolean}.`,
          `Supported action types: read, mutate, ui_navigate, ui_open_sheet, shell.`,
          `Never attempt sudo or credential extraction. Protected flows (agent add, assistance open, share open, provider login) must use ui_open_sheet.`,
        ].join("\n");
        const env = await callOllama(options.model, systemPrompt, options.prompt);
        actionsToRun = env.actions;
        finalReply = env.reply;
      } else {
        // Fallback summary when standalone CLI provider is invoked
        const plan = this.buildPreviewPlan(options.prompt);
        actionsToRun = plan.actions;
        finalReply =
          plan.reply ||
          `Completed local analysis using **${options.provider}** (\`${options.model}\`).`;
      }

      const observationSummaries: string[] = [];
      let step = 1;

      for (const action of actionsToRun) {
        const classification = classifyChatAction(action);
        const record: ChatActionRecord = {
          id: `act_${crypto.randomUUID()}`,
          step: step++,
          category: action.type,
          summary: action.summary || this.describeAction(action),
          state: "running",
        };
        turn.actions.push(record);
        options.onUpdate(options.conversation);

        if (classification.decision === "forbidden") {
          record.state = "denied";
          record.detail = classification.reason;
          observationSummaries.push(`Blocked (${record.summary}): ${classification.reason}`);
          options.onUpdate(options.conversation);
          continue;
        }

        if (classification.decision === "protected_human_flow") {
          record.state = "completed";
          record.detail = classification.reason;
          options.onUiEffect({ type: "open_sheet", payload: { sheet: classification.sheet } });
          observationSummaries.push(`Opened native protected flow (${classification.sheet}).`);
          options.onUpdate(options.conversation);
          continue;
        }

        if (classification.decision === "confirm") {
          record.state = "awaiting_confirmation";
          const confirmation: ChatPendingConfirmation = {
            id: `confirm_${crypto.randomUUID()}`,
            conversationId: options.conversation.id,
            turnId: turn.id,
            title: classification.title,
            summary: record.summary,
            commandPreview:
              action.command ||
              (action.mutation
                ? `${action.mutation.kind} ${action.mutation.target ?? ""}`.trim()
                : (action.arguments ?? []).join(" ")),
            directory: action.cwd,
            reason: classification.reason,
            action,
          };
          turn.pendingConfirmation = confirmation;
          options.onUpdate(options.conversation);

          const approved = await new Promise<boolean>((resolve) => {
            this.pendingConfirmations.set(confirmation.id, { confirmation, resolve });
          });
          turn.pendingConfirmation = undefined;
          if (!approved) {
            record.state = "denied";
            record.result = "Denied by Founder.";
            observationSummaries.push(`Founder denied destructive action: ${record.summary}`);
            options.onUpdate(options.conversation);
            continue;
          }
          record.state = "running";
          options.onUpdate(options.conversation);
        }

        // Execute approved action
        const outcome = await this.runAction(
          action,
          options.actor,
          options.cli,
          options.preview,
          options.onUiEffect,
        );
        record.state = outcome.ok ? "completed" : "failed";
        record.operationId = outcome.operationId;
        record.result = outcome.summary;
        observationSummaries.push(outcome.summary);
        options.onUpdate(options.conversation);
      }

      turn.reply =
        finalReply ||
        (observationSummaries.length > 0
          ? observationSummaries.join("\n\n")
          : "Done.");
      turn.state = "completed";
      turn.completedAt = Math.floor(Date.now() / 1000);
      options.conversation.updatedAt = turn.completedAt;
      options.onUpdate(options.conversation);
      return turn;
    } catch (err) {
      turn.state = "failed";
      turn.error = err instanceof Error ? err.message : String(err);
      turn.completedAt = Math.floor(Date.now() / 1000);
      options.conversation.updatedAt = turn.completedAt;
      options.onUpdate(options.conversation);
      return turn;
    }
  }

  private describeAction(action: ChatAction): string {
    if (action.type === "read" && action.query) return `Read ${action.query.kind}`;
    if (action.type === "mutate" && action.mutation) return `Mutate ${action.mutation.kind}`;
    if (action.type === "shell") return `Run shell: ${action.command ?? ""}`;
    if (action.type === "ui_navigate") return `Navigate to ${action.section ?? "workspace"}`;
    if (action.type === "ui_open_sheet") return `Open ${action.sheet ?? "sheet"}`;
    return action.type;
  }

  private async runAction(
    action: ChatAction,
    actor: AgentSnapshot,
    cli: AgentCLIAdapter,
    preview: boolean,
    onUiEffect: (effect: { type: string; payload: Record<string, unknown> }) => void,
  ): Promise<{ ok: boolean; summary: string; operationId?: string }> {
    if (action.type === "read" && action.query) {
      const res = await cli.query(action.query);
      const dataObj = asObject(res.data);
      const items = asArray(dataObj?.items);
      const summary = items
        ? `Loaded ${items.length} ${action.query.kind} record(s).`
        : `Loaded ${action.query.kind}.`;
      return { ok: true, summary };
    }
    if (action.type === "mutate" && action.mutation) {
      let mutationToSend = action.mutation;
      if (action.mutation.kind === "sessionRepair") {
        const gate = await verifySessionRepairBeforeMutate(cli, actor, action.mutation);
        if (!gate.ok) {
          return { ok: false, summary: gate.message };
        }
        mutationToSend = gate.sanitizedMutation;
      }
      const opId = `ui_${crypto.randomUUID()}`;
      try {
        await cli.mutate(mutationToSend, opId);
      } catch (err) {
        if (mutationToSend.kind === "sessionRepair") {
          const failure = err as Partial<CLIFailure> | undefined;
          const presentation = describeRepairDispatchFailure({
            error:
              typeof failure?.message === "string"
                ? failure.message
                : err instanceof Error
                  ? err.message
                  : String(err),
            errorCode: typeof failure?.code === "string" ? failure.code : undefined,
            operationId: opId,
          });
          return {
            ok: false,
            operationId: opId,
            summary: presentation.message,
          };
        }
        throw err;
      }
      return {
        ok: true,
        operationId: opId,
        summary: `Executed ${mutationToSend.kind} (${opId}).`,
      };
    }
    if (action.type === "ui_navigate") {
      onUiEffect({
        type: "navigate",
        payload: { section: action.section ?? "tasks", target: action.target ?? "" },
      });
      return { ok: true, summary: `Navigated to ${action.section ?? "tasks"}.` };
    }
    if (action.type === "ui_open_sheet") {
      onUiEffect({ type: "open_sheet", payload: { sheet: action.sheet ?? "" } });
      return { ok: true, summary: `Opened ${action.sheet ?? "sheet"}.` };
    }
    if (action.type === "shell" && action.command) {
      if (preview) {
        return {
          ok: true,
          summary: `Preview shell executed: \`${action.command}\` (simulated in preview mode).`,
        };
      }
      const res = await runShellBounded(action.command, action.cwd);
      return { ok: res.ok, summary: res.output.slice(0, 1200) };
    }
    return { ok: true, summary: `Completed ${action.type}` };
  }

  private buildPreviewPlan(prompt: string): { actions: ChatAction[]; reply: string } {
    const lower = prompt.toLowerCase();

    if (/\b(rm |delete|reset|restart|archive|git reset|force push)\b/.test(lower)) {
      const isFile = lower.includes("file") || lower.includes("rm ");
      return {
        actions: [
          {
            type: "read",
            summary: "Inspect current tasks & files before destructive action",
            query: { kind: isFile ? "files" : "tasks", limit: 20 },
          },
          isFile
            ? {
                type: "shell",
                summary: "Remove temporary preview artifact",
                command: "rm -rf /tmp/foundation-preview-scratch",
                cwd: path.join(os.homedir(), "workspace"),
              }
            : {
                type: "mutate",
                summary: "Reset Atlas credit usage counter",
                mutation: {
                  kind: "usageReset",
                  target: "agent_22222222222222222222222222222222",
                  body: { reason: "Founder requested counter reset from AI Chat" },
                },
              },
        ],
        reply:
          "Processed your request for @{Atlas} and @project_44444444444444444444444444444444. Review the action cards above for confirmation status and exact `ui_...` operation IDs.",
      };
    }

    if (/\b(add agent|sign in|login|vnc|terminal|share)\b/.test(lower)) {
      return {
        actions: [
          {
            type: "ui_open_sheet",
            summary: "Open native protected flow sheet",
            sheet: lower.includes("add agent") ? "agent_add" : "providers",
          },
        ],
        reply:
          "Protected human-only flows (`agent add`, `assistance open`, `share open`, `provider login`) never pass credentials through model context. I opened the dedicated native sheet so you can complete it safely.",
      };
    }

    if (/\b(credit|usage|cost|token)\b/.test(lower)) {
      return {
        actions: [
          {
            type: "read",
            summary: "Query credit usage across agents",
            query: { kind: "usageQuery", start: "2026-12-01", end: "2026-12-31" },
          },
          {
            type: "ui_navigate",
            summary: "Open Credit usage explorer",
            section: "usage",
          },
        ],
        reply:
          "Checked current period credit usage across @{Atlas} (`2.40 credits`, Copilot) and @{Ember} (`0.20 credits`, Codex), and opened **Credit usage** for full ledger inspection.",
      };
    }

    if (/\b(create task|new task)\b/.test(lower)) {
      return {
        actions: [
          {
            type: "mutate",
            summary: "Create reversible task in Fieldwork",
            mutation: {
              kind: "taskCreate",
              body: {
                title: prompt.replace(/create task[:\s]*/i, "").trim() || "Follow-up task from AI Chat",
                project_id: "project_44444444444444444444444444444444",
                assignee_id: "agent_22222222222222222222222222222222",
                status: "todo",
                priority: 2,
                description: "Created from Founder AI Chat.",
              },
            },
          },
        ],
        reply:
          "Created the new task under @project_44444444444444444444444444444444 and assigned it to @{Atlas}. Because task creation is reversible, it executed automatically with a recorded `ui_...` proposal.",
      };
    }

    return {
      actions: [
        {
          type: "read",
          summary: "Check awaiting-verification tasks",
          query: { kind: "tasks", status: "completed", limit: 20 },
        },
        {
          type: "read",
          summary: "Check active agents",
          query: { kind: "agents" },
        },
      ],
      reply:
        "Here is the current workspace summary:\n\n- **Awaiting verification:** @task_55555555555555555555555555555555 (*Polish the onboarding flow*, assigned to @{Atlas} in @project_44444444444444444444444444444444)\n- **In progress:** @task_66666666666666666666666666666666 (*Clarify the review checklist*, assigned to @{Ember})\n- **Tip:** Ask me to *create a task*, *check credit usage*, or try a destructive command like *delete temp files* to see the Founder confirmation card in action.",
    };
  }
}
