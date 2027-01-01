import type { ChatAction, Mutation } from "./types.js";
import { asString } from "./types.js";
import {
  isIdentityChangingCommand,
  isIdentityChangingFlag,
  resolveCliCommand,
  SUPPORTED_TYPED_MUTATION_KINDS,
} from "./commandPolicy.js";

export type CommandClassification =
  | { decision: "auto" }
  | { decision: "confirm"; title: string; reason: string }
  | { decision: "forbidden"; reason: string }
  | { decision: "protected_human_flow"; sheet: string; reason: string };

const DESTRUCTIVE_MUTATION_KINDS = new Set<Mutation["kind"]>([
  "fileDelete",
  "runtimeReset",
  "nativeRestart",
  "usageReset",
  "sessionRepair",
]);

const PROTECTED_MUTATION_KINDS = new Set<Mutation["kind"]>([
  "agentAdd",
  "assistanceOpen",
  "sharingOpen",
]);

const FORBIDDEN_SHELL_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /(?:^|[;&|]\s*)sudo\b/, reason: "Privilege escalation (sudo) is not permitted from AI Chat." },
  { pattern: /(?:^|[;&|]\s*)su\b/, reason: "Switching user with su is not permitted from AI Chat." },
  { pattern: /(?:^|[;&|]\s*)(vi|vim|nvim|nano|emacs|less|more|top|htop)\b/, reason: "Interactive terminal editors and pagers cannot run inside captured AI Chat shell calls." },
  { pattern: /\btail\s+(-[a-zA-Z]*f|--follow)\b/, reason: "Non-terminating tail -f commands are blocked in AI Chat." },
  { pattern: /(?:^|[;&|]\s*)(security\s+find-generic-password|cat\s+~\/\.ssh\/id_|printenv\b.*(?:KEY|TOKEN|SECRET))/, reason: "Credential extraction is forbidden in AI Chat." },
];

const CONFIRM_SHELL_PATTERNS: Array<{ pattern: RegExp; title: string; reason: string }> = [
  { pattern: /(?:^|[;&|]\s*)(rm|unlink|shred)\b/, title: "Delete files or directories", reason: "Removing files via rm/unlink is irreversible and requires Founder confirmation." },
  { pattern: /\bgit\s+reset\s+--hard\b/, title: "Hard Git reset", reason: "git reset --hard discards uncommitted work and requires Founder confirmation." },
  { pattern: /\bgit\s+clean\s+-[a-zA-Z]*f/, title: "Force Git clean", reason: "git clean -f permanently deletes untracked files." },
  { pattern: /\bgit\s+push\s+(?:.*--force|.*-f\b)/, title: "Force Git push", reason: "Force pushing rewrites remote history and requires Founder confirmation." },
  { pattern: /\bgit\s+branch\s+-D\b/, title: "Force-delete Git branch", reason: "Force-deleting a branch can lose unmerged commits." },
  { pattern: /\bgit\s+stash\s+(?:drop|clear)\b/, title: "Drop Git stash", reason: "Dropping or clearing stashes permanently deletes saved changes." },
  { pattern: /\bgh\s+pr\s+merge\b/, title: "Merge GitHub Pull Request", reason: "Merging a pull request is irreversible and requires Founder confirmation." },
  { pattern: /\bgh\s+(?:repo|release|issue)\s+delete\b/, title: "Delete GitHub resource", reason: "Deleting a GitHub resource is irreversible." },
  { pattern: /(?:^|[;&|]\s*)(kill|killall|pkill)\b/, title: "Terminate process", reason: "Killing running processes requires Founder confirmation." },
  { pattern: /\b(mkfs|dd\s+if=|fdisk|parted|shutdown|reboot)\b/, title: "Destructive system command", reason: "Disk or system-level destructive commands require Founder confirmation." },
  { pattern: /\bdocker\s+(?:rm|rmi|system\s+prune|volume\s+rm)\b/, title: "Remove Docker resources", reason: "Removing Docker containers/images/volumes is destructive." },
  { pattern: /\bfind\b.*-delete\b/, title: "Recursive find -delete", reason: "find -delete permanently removes matching files." },
  { pattern: /\brsync\b.*--delete\b/, title: "Rsync with --delete", reason: "rsync --delete removes files at the destination." },
];

export function classifyShellCommand(command: string): CommandClassification {
  const trimmed = command.trim();
  if (!trimmed) {
    return { decision: "forbidden", reason: "Empty shell command." };
  }
  for (const rule of FORBIDDEN_SHELL_PATTERNS) {
    if (rule.pattern.test(trimmed)) {
      return { decision: "forbidden", reason: rule.reason };
    }
  }
  if (/\bagent-cli\b.*\b(agent\s+add|assistance\s+open|share\s+open|provider\s+login)\b/.test(trimmed)) {
    return {
      decision: "protected_human_flow",
      sheet: "protected_terminal",
      reason: "Protected human-only flows must open in the app's native terminal/viewer sheet so credentials never enter model context.",
    };
  }
  for (const rule of CONFIRM_SHELL_PATTERNS) {
    if (rule.pattern.test(trimmed)) {
      return { decision: "confirm", title: rule.title, reason: rule.reason };
    }
  }
  return { decision: "auto" };
}

export function classifyMutation(mutation: Mutation): CommandClassification {
  if (!mutation || typeof mutation !== "object" || typeof mutation.kind !== "string") {
    return { decision: "forbidden", reason: "Mutation payload is missing or invalid." };
  }
  if (mutation.kind === "cliCommand") {
    const resolved = resolveCliCommand(mutation);
    if (resolved.status === "denied") {
      return { decision: "forbidden", reason: resolved.reason };
    }
    if (resolved.status === "protected_terminal") {
      return {
        decision: "protected_human_flow",
        sheet: resolved.sheet,
        reason: resolved.reason,
      };
    }
    return classifyMutation(resolved.mutation);
  }
  if (!SUPPORTED_TYPED_MUTATION_KINDS.has(mutation.kind)) {
    return {
      decision: "forbidden",
      reason: `Unsupported mutation kind: ${String(mutation.kind)}`,
    };
  }
  if (PROTECTED_MUTATION_KINDS.has(mutation.kind)) {
    return {
      decision: "protected_human_flow",
      sheet: mutation.kind === "agentAdd" ? "agent_add" : "sharing",
      reason: "Protected human-only flows open in native terminal or viewer sheets.",
    };
  }
  if (DESTRUCTIVE_MUTATION_KINDS.has(mutation.kind)) {
    const titles: Partial<Record<Mutation["kind"], string>> = {
      fileDelete: "Delete shared file",
      runtimeReset: "Reset agent runtime",
      nativeRestart: "Restart native agent service",
      usageReset: "Reset credit usage counter",
      sessionRepair: "Recover closed agent session",
    };
    return {
      decision: "confirm",
      title: titles[mutation.kind] ?? `Confirm ${mutation.kind}`,
      reason: "This irreversible or high-impact Foundation action requires explicit Founder confirmation.",
    };
  }
  if (mutation.kind === "projectChange" && mutation.body && "support_routes" in mutation.body) {
    return { decision: "confirm", title: "Replace support routes", reason: "This changes how future and outstanding support requests are assigned." };
  }
  if (mutation.kind === "taskChange") {
    if (mutation.body?.kind === "dismiss-support") {
      return { decision: "confirm", title: "Dismiss support request", reason: "Dismissing support can cancel unfinished work and release the waiting owner." };
    }
    const status = asString(mutation.body?.status);
    const archived = mutation.body?.archived === true;
    if (archived || status === "cancelled" || status === "wont-do") {
      return {
        decision: "confirm",
        title: archived ? "Archive task" : `Mark task as ${status}`,
        reason: "Cancelling or archiving tasks requires explicit Founder confirmation.",
      };
    }
  }
  return { decision: "auto" };
}

export function classifyChatAction(action: ChatAction): CommandClassification {
  switch (action.type) {
    case "read":
    case "ui_navigate":
    case "ui_task_filters":
    case "ui_open_sheet":
      return { decision: "auto" };
    case "shell":
      return classifyShellCommand(action.command ?? "");
    case "mutate":
      if (!action.mutation) {
        return { decision: "forbidden", reason: "Mutation payload is missing." };
      }
      return classifyMutation(action.mutation);
    case "cli": {
      const args = (action.arguments ?? []).filter((a): a is string => typeof a === "string");
      if (args.some((arg) => isIdentityChangingFlag(arg))) {
        return {
          decision: "forbidden",
          reason: "Overriding CLI configuration (--config) outside the connected account is not permitted.",
        };
      }
      if (isIdentityChangingCommand(args)) {
        return {
          decision: "forbidden",
          reason: `Identity-changing command '${args.slice(0, 2).join(" ")}' is not permitted from AI Chat.`,
        };
      }
      const resolved = resolveCliCommand({
        kind: "cliCommand",
        body: { arguments: args },
      });
      if (resolved.status === "protected_terminal") {
        return {
          decision: "protected_human_flow",
          sheet: resolved.sheet,
          reason: "Protected CLI flows must launch in the interactive human terminal.",
        };
      }
      if (resolved.status === "mutation") {
        const classified = classifyMutation(resolved.mutation);
        if (classified.decision !== "auto") {
          return classified;
        }
      }
      const joined = args.join(" ");
      if (/\b(agent\s+add|assistance\s+open|share\s+open|provider\s+login)\b/.test(joined)) {
        return {
          decision: "protected_human_flow",
          sheet: "protected_terminal",
          reason: "Protected CLI flows must launch in the interactive human terminal.",
        };
      }
      if (/\b(delete|revoke|reset|restart|recover|upgrade\s+apply|archive)\b/.test(joined)) {
        return {
          decision: "confirm",
          title: `Run agent-cli ${joined}`,
          reason: "Irreversible agent-cli operations require Founder confirmation.",
        };
      }
      return { decision: "auto" };
    }
    case "transfer":
      return { decision: "auto" };
  }
}
