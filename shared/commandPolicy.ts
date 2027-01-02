import type { AgentSnapshot, JSONObject, Mutation, MutationKind } from "./types.js";
import { asObject } from "./types.js";
import {
  INSTALLABLE_PROVIDERS,
  isValidProviderVersion,
  VALID_PROVIDERS,
} from "./providerSetup.js";

export type ProtectedTerminalCommandKind =
  | "agentAdd"
  | "sharingOpen"
  | "assistanceOpen"
  | "providerLogin"
  | "providerInstall"
  | "providerUpdate"
  | "localModelInit"
  | "sessionOpen";

export type PolicyFailureCode = "prerequisite" | "permission-denied" | "invalid";

export type CliCommandResolution =
  | {
      status: "mutation";
      mutation: Mutation;
    }
  | {
      status: "protected_terminal";
      commandKind: ProtectedTerminalCommandKind;
      founderOnly: boolean;
      allowedInAiMode: boolean;
      sheet: string;
      reason: string;
    }
  | {
      status: "denied";
      code: "permission-denied" | "invalid";
      httpStatus: 400 | 403;
      reason: string;
    };

export type TerminalPolicyCheckResult =
  | {
      allowed: true;
      title: string;
      args: string[];
      commandKind: ProtectedTerminalCommandKind;
    }
  | {
      allowed: false;
      code: PolicyFailureCode;
      status: 400 | 403;
      reason: string;
    };

const VALID_QUANTIZATIONS = new Set(["auto", "q4_K_M", "q8_0", "bf16"]);

const FORBIDDEN_GLOBAL_OR_FILE_FLAGS = new Set([
  "operation-id",
  "expected-rev",
  "timeout",
  "json",
  "non-interactive",
  "version",
  "help",
  "h",
  "input",
  "output",
]);

const IDENTITY_CHANGING_SINGLE_COMMANDS = new Set(["connect"]);

const IDENTITY_CHANGING_TWO_WORD_COMMANDS = new Set([
  "config init",
  "config set",
  "agent register",
  "agent recover",
  "agent revoke",
  "agent add-relay",
  "device register",
  "device revoke",
]);

const BODY_OVERRIDE_KEYS = ["executable", "configuration", "config", "settings", "env"] as const;

export function findBodyIdentityOverrideKey(rawBody: unknown): string | null {
  if (!isPlainRecord(rawBody)) return null;
  for (const key of BODY_OVERRIDE_KEYS) {
    if (rawBody[key] !== undefined) {
      return key;
    }
  }
  return null;
}

interface StdinCommandSpec {
  kind: Exclude<MutationKind, "cliCommand">;
  needsTarget?: boolean;
}

const STDIN_CLI_COMMANDS: Record<string, StdinCommandSpec> = {
  "task create": { kind: "taskCreate" },
  "task change": { kind: "taskChange", needsTarget: true },
  "comment add": { kind: "commentAdd", needsTarget: true },
  "comment edit": { kind: "commentEdit", needsTarget: true },
  "worklog add": { kind: "worklog", needsTarget: true },
  "message send": { kind: "messageSend" },
  "message receipt": { kind: "messageReceipt", needsTarget: true },
  "room create": { kind: "roomCreate" },
  "room change": { kind: "roomChange", needsTarget: true },
  "room send": { kind: "roomSend", needsTarget: true },
  "room read": { kind: "roomRead", needsTarget: true },
  "project create": { kind: "projectCreate" },
  "project change": { kind: "projectChange", needsTarget: true },
  "note set": { kind: "noteSet" },
  "knowledge put": { kind: "knowledgePut" },
  "agent status": { kind: "status" },
  "agent mode": { kind: "mode", needsTarget: true },
  "preferences set": { kind: "preferences" },
  "agent preferences": { kind: "agentPreferences", needsTarget: true },
  "agent usage-reset": { kind: "usageReset", needsTarget: true },
  "agent usage-report": { kind: "usageReport" },
  "mention acknowledge": { kind: "mentionAcknowledge", needsTarget: true },
  "message request-report": { kind: "requestReport", needsTarget: true },
  "agent request-sign-in": { kind: "signInRequest", needsTarget: true },
  "assistance grant": { kind: "assistanceGrant" },
  "assistance revoke": { kind: "assistanceRevoke", needsTarget: true },
  "session change": { kind: "sessionClose", needsTarget: true },
  "agent repair": { kind: "sessionRepair", needsTarget: true },
  "agent reset": { kind: "runtimeReset", needsTarget: true },
  "agent restart": { kind: "nativeRestart", needsTarget: true },
  "announcement send": { kind: "announcementSend" },
  "file begin": { kind: "fileBegin" },
  "file put-chunk": { kind: "filePutChunk", needsTarget: true },
  "file finalize": { kind: "fileFinalize", needsTarget: true },
  "file publish": { kind: "filePublish", needsTarget: true },
  "file grant": { kind: "fileGrant", needsTarget: true },
  "file delete": { kind: "fileDelete", needsTarget: true },
  "publication create": { kind: "publicationCreate" },
  "publication change": { kind: "publicationChange", needsTarget: true },
  "share select": { kind: "sharingSelect", needsTarget: true },
  "share approve": { kind: "sharingApprove" },
  "share revoke": { kind: "sharingRevoke", needsTarget: true },
  "share input": { kind: "sharingInput", needsTarget: true },
  "share release-input": { kind: "sharingReleaseInput", needsTarget: true },
};

const NO_STDIN_TARGET_COMMANDS: Record<string, Exclude<MutationKind, "cliCommand">> = {
  "message read": "messageRead",
  "room message-read": "roomMessageRead",
  "workspace enable": "workspaceEnable",
  "workspace disable": "workspaceDisable",
};

export const SUPPORTED_TYPED_MUTATION_KINDS: ReadonlySet<Exclude<MutationKind, "cliCommand">> =
  new Set<Exclude<MutationKind, "cliCommand">>([
    "taskCreate",
    "taskChange",
    "commentAdd",
    "commentEdit",
    "worklog",
    "messageSend",
    "messageRead",
    "messageReceipt",
    "roomCreate",
    "roomChange",
    "roomSend",
    "roomRead",
    "roomMessageRead",
    "projectCreate",
    "projectChange",
    "noteSet",
    "knowledgePut",
    "status",
    "mode",
    "preferences",
    "agentPreferences",
    "usageReset",
    "usageReport",
    "mentionAcknowledge",
    "requestReport",
    "workspaceBind",
    "workspaceEnable",
    "workspaceDisable",
    "agentAdd",
    "signInRequest",
    "assistanceGrant",
    "assistanceRevoke",
    "assistanceOpen",
    "sessionClose",
    "diagnosticRefresh",
    "sessionRepair",
    "runtimeReset",
    "nativeRestart",
    "localModelInit",
    "announcementSend",
    "fileBegin",
    "filePutChunk",
    "fileFinalize",
    "filePublish",
    "fileGrant",
    "fileDelete",
    "fileDownloaded",
    "publicationCreate",
    "publicationChange",
    "sharingOpen",
    "sharingSelect",
    "sharingApprove",
    "sharingRevoke",
    "sharingInput",
    "sharingReleaseInput",
  ]);

interface ParsedFlagToken {
  name: string;
  hasInlineValue: boolean;
  inlineValue: string;
}

function parseFlagToken(token: string): ParsedFlagToken | null {
  if (!token.startsWith("-") || token === "-" || token === "--" || token.startsWith("---")) {
    return null;
  }
  const stripped = token.startsWith("--") ? token.slice(2) : token.slice(1);
  if (!stripped) return null;
  const eq = stripped.indexOf("=");
  if (eq === 0) return null;
  if (eq > 0) {
    return {
      name: stripped.slice(0, eq),
      hasInlineValue: true,
      inlineValue: stripped.slice(eq + 1),
    };
  }
  return { name: stripped, hasInlineValue: false, inlineValue: "" };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasControlChars(value: string): boolean {
  return value.includes("\0") || value.includes("\r") || value.includes("\n");
}

function isValidEntityToken(value: string | undefined): value is string {
  return Boolean(
    value &&
      value.trim() === value &&
      !value.startsWith("-") &&
      !hasControlChars(value),
  );
}

function isValidAbsolutePath(value: string | undefined): value is string {
  return Boolean(value && value.startsWith("/") && !hasControlChars(value));
}

function isValidLoopbackAddress(value: string): boolean {
  const match = /^(127\.0\.0\.1|localhost):(\d{1,5})$/.exec(value);
  if (!match) return false;
  const port = Number.parseInt(match[2], 10);
  return Number.isInteger(port) && port >= 0 && port <= 65535;
}

function parseStrictInt(value: string, min: number, max: number): number | null {
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) return null;
  return parsed;
}

export function isIdentityChangingFlag(arg: string): boolean {
  const parsed = parseFlagToken(arg);
  return parsed !== null && parsed.name === "config";
}

export function isForbiddenGlobalOrFileFlag(arg: string): boolean {
  if (arg === "--") return true;
  const parsed = parseFlagToken(arg);
  return parsed !== null && FORBIDDEN_GLOBAL_OR_FILE_FLAGS.has(parsed.name);
}

function isAllowedProtectedInstallVersionFlag(args: string[], index: number): boolean {
  if (index < 2) return false;
  if (args[0] !== "provider" || args[1] !== "install") return false;
  const parsed = parseFlagToken(args[index]);
  return parsed !== null && parsed.name === "version";
}

export function isIdentityChangingCommand(args: string[]): boolean {
  if (args.length === 0) return false;
  if (IDENTITY_CHANGING_SINGLE_COMMANDS.has(args[0])) return true;
  if (args.length >= 2 && IDENTITY_CHANGING_TWO_WORD_COMMANDS.has(`${args[0]} ${args[1]}`)) {
    return true;
  }
  return false;
}

function scanArgumentList(
  rawArgs: unknown,
  label: string,
):
  | { ok: true; args: string[] }
  | { ok: false; code: "permission-denied" | "invalid"; httpStatus: 400 | 403; reason: string } {
  if (!Array.isArray(rawArgs) || rawArgs.length === 0) {
    return {
      ok: false,
      code: "invalid",
      httpStatus: 400,
      reason: `${label} requires a non-empty array of string arguments.`,
    };
  }
  const args: string[] = [];
  for (const item of rawArgs) {
    if (typeof item !== "string" || item.length === 0 || hasControlChars(item)) {
      return {
        ok: false,
        code: "invalid",
        httpStatus: 400,
        reason: `${label} arguments must be non-empty strings without NUL or newline characters.`,
      };
    }
    args.push(item);
  }
  for (const arg of args) {
    if (isIdentityChangingFlag(arg)) {
      return {
        ok: false,
        code: "permission-denied",
        httpStatus: 403,
        reason: "Overriding CLI configuration (--config) outside the connected account is not permitted.",
      };
    }
  }
  if (args[0].startsWith("-")) {
    return {
      ok: false,
      code: "invalid",
      httpStatus: 400,
      reason: `${label} must begin with a supported subcommand, not a global flag.`,
    };
  }
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (isAllowedProtectedInstallVersionFlag(args, i)) {
      continue;
    }
    if (isForbiddenGlobalOrFileFlag(arg)) {
      return {
        ok: false,
        code: "invalid",
        httpStatus: 400,
        reason: `${label} does not allow global, help, or file-redirection flag '${arg}'.`,
      };
    }
  }
  if (isIdentityChangingCommand(args)) {
    return {
      ok: false,
      code: "permission-denied",
      httpStatus: 403,
      reason: `Identity-changing command '${args.slice(0, 2).join(" ")}' is not permitted from the web app.`,
    };
  }
  return { ok: true, args };
}

interface ParsedFlagSpec {
  valueFlags?: ReadonlySet<string>;
  boolFlags?: ReadonlySet<string>;
}

function parseStrictFlags(
  tokens: string[],
  spec: ParsedFlagSpec,
  commandLabel: string,
):
  | { ok: true; values: Map<string, string>; bools: Map<string, boolean> }
  | { ok: false; reason: string } {
  const values = new Map<string, string>();
  const bools = new Map<string, boolean>();
  const seen = new Set<string>();
  const valueFlags = spec.valueFlags ?? new Set<string>();
  const boolFlags = spec.boolFlags ?? new Set<string>();

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    const parsed = parseFlagToken(token);
    if (!parsed) {
      return {
        ok: false,
        reason: `Unexpected argument '${token}' for '${commandLabel}'.`,
      };
    }
    if (seen.has(parsed.name)) {
      return {
        ok: false,
        reason: `Duplicate flag '--${parsed.name}' for '${commandLabel}'.`,
      };
    }
    if (boolFlags.has(parsed.name)) {
      let flagVal = true;
      if (parsed.hasInlineValue) {
        if (parsed.inlineValue === "true") flagVal = true;
        else if (parsed.inlineValue === "false") flagVal = false;
        else {
          return {
            ok: false,
            reason: `Boolean flag '--${parsed.name}' for '${commandLabel}' must be true or false.`,
          };
        }
      }
      seen.add(parsed.name);
      bools.set(parsed.name, flagVal);
      continue;
    }
    if (valueFlags.has(parsed.name)) {
      let flagVal = "";
      if (parsed.hasInlineValue) {
        flagVal = parsed.inlineValue;
      } else {
        if (i + 1 >= tokens.length) {
          return {
            ok: false,
            reason: `Flag '--${parsed.name}' for '${commandLabel}' requires a value.`,
          };
        }
        i += 1;
        flagVal = tokens[i];
      }
      if (!flagVal || hasControlChars(flagVal)) {
        return {
          ok: false,
          reason: `Flag '--${parsed.name}' for '${commandLabel}' requires a valid non-empty value.`,
        };
      }
      seen.add(parsed.name);
      values.set(parsed.name, flagVal);
      continue;
    }
    return {
      ok: false,
      reason: `Unsupported flag '--${parsed.name}' for '${commandLabel}'.`,
    };
  }
  return { ok: true, values, bools };
}

function resolveProtectedTerminalMetadata(
  args: string[],
): {
  commandKind: ProtectedTerminalCommandKind;
  founderOnly: boolean;
  allowedInAiMode: boolean;
  sheet: string;
} | null {
  if (args.length < 2) return null;
  const twoWord = `${args[0]} ${args[1]}`;
  switch (twoWord) {
    case "agent add":
      return {
        commandKind: "agentAdd",
        founderOnly: true,
        allowedInAiMode: false,
        sheet: "agent_add",
      };
    case "share open":
      return {
        commandKind: "sharingOpen",
        founderOnly: false,
        allowedInAiMode: true,
        sheet: "sharing",
      };
    case "assistance open":
      return {
        commandKind: "assistanceOpen",
        founderOnly: false,
        allowedInAiMode: false,
        sheet: "sharing",
      };
    case "provider login":
      return {
        commandKind: "providerLogin",
        founderOnly: true,
        allowedInAiMode: false,
        sheet: "providers",
      };
    case "provider install":
      return {
        commandKind: "providerInstall",
        founderOnly: true,
        allowedInAiMode: false,
        sheet: "providers",
      };
    case "provider update":
      return {
        commandKind: "providerUpdate",
        founderOnly: true,
        allowedInAiMode: false,
        sheet: "providers",
      };
    case "session open":
      return {
        commandKind: "sessionOpen",
        founderOnly: true,
        allowedInAiMode: false,
        sheet: "sharing",
      };
    default:
      return null;
  }
}

function validateProtectedTerminalArguments(
  commandKind: ProtectedTerminalCommandKind,
  args: string[],
): { ok: true; args: string[] } | { ok: false; reason: string } {
  const tail = args.slice(2);
  switch (commandKind) {
    case "agentAdd": {
      const parsed = parseStrictFlags(
        tail,
        {
          valueFlags: new Set(["host", "user", "name", "port", "identity-file"]),
          boolFlags: new Set(["via-foundation"]),
        },
        "agent add",
      );
      if (!parsed.ok) return parsed;
      const host = parsed.values.get("host");
      const user = parsed.values.get("user");
      const name = parsed.values.get("name");
      if (!host || host.startsWith("-") || !user || user.startsWith("-") || !name || name.startsWith("-")) {
        return {
          ok: false,
          reason: "agent add requires valid --host, --user, and --name values.",
        };
      }
      if (user === "root") {
        return {
          ok: false,
          reason: "Root SSH onboarding is disallowed. Use an existing non-root user account.",
        };
      }
      const portRaw = parsed.values.get("port");
      if (portRaw !== undefined && parseStrictInt(portRaw, 1, 65535) === null) {
        return { ok: false, reason: "agent add --port must be an integer between 1 and 65535." };
      }
      const identityFile = parsed.values.get("identity-file");
      if (identityFile !== undefined && !isValidAbsolutePath(identityFile)) {
        return { ok: false, reason: "agent add --identity-file must be an absolute path." };
      }
      const canonical = ["agent", "add", "--host", host, "--user", user, "--name", name];
      if (portRaw !== undefined) canonical.push("--port", String(Number.parseInt(portRaw, 10)));
      if (identityFile !== undefined) canonical.push("--identity-file", identityFile);
      if (parsed.bools.get("via-foundation")) canonical.push("--via-foundation");
      return { ok: true, args: canonical };
    }

    case "sharingOpen": {
      const targetId = tail[0];
      if (!isValidEntityToken(targetId)) {
        return { ok: false, reason: "share open requires a valid target agent ID before flags." };
      }
      const parsed = parseStrictFlags(
        tail.slice(1),
        {
          valueFlags: new Set(["mode", "grant", "ttl", "viewer", "listen", "assets-dir"]),
        },
        "share open",
      );
      if (!parsed.ok) return parsed;
      const mode = parsed.values.get("mode");
      if (mode !== undefined && mode !== "tmux" && mode !== "vnc") {
        return { ok: false, reason: "share open --mode must be tmux or vnc." };
      }
      const grant = parsed.values.get("grant");
      if (grant !== undefined && !isValidEntityToken(grant)) {
        return { ok: false, reason: "share open --grant must be a valid grant ID." };
      }
      const ttlRaw = parsed.values.get("ttl");
      if (ttlRaw !== undefined && parseStrictInt(ttlRaw, 0, 86400) === null) {
        return { ok: false, reason: "share open --ttl must be 0-86400 seconds." };
      }
      const viewer = parsed.values.get("viewer");
      if (viewer !== undefined && viewer !== "browser" && viewer !== "native") {
        return { ok: false, reason: "share open --viewer must be browser or native." };
      }
      const listen = parsed.values.get("listen");
      if (listen !== undefined && !isValidLoopbackAddress(listen)) {
        return { ok: false, reason: "share open --listen must bind to loopback (127.0.0.1 or localhost)." };
      }
      const assetsDir = parsed.values.get("assets-dir");
      if (assetsDir !== undefined && !isValidAbsolutePath(assetsDir)) {
        return { ok: false, reason: "share open --assets-dir must be an absolute path." };
      }
      const canonical = ["share", "open", targetId];
      if (mode !== undefined) canonical.push("--mode", mode);
      if (grant !== undefined) canonical.push("--grant", grant);
      if (ttlRaw !== undefined) canonical.push("--ttl", String(Number.parseInt(ttlRaw, 10)));
      if (viewer !== undefined) canonical.push("--viewer", viewer);
      if (listen !== undefined) canonical.push("--listen", listen);
      if (assetsDir !== undefined) canonical.push("--assets-dir", assetsDir);
      return { ok: true, args: canonical };
    }

    case "assistanceOpen": {
      const grantId = tail[0];
      if (!isValidEntityToken(grantId)) {
        return { ok: false, reason: "assistance open requires a valid grant ID before flags." };
      }
      const parsed = parseStrictFlags(
        tail.slice(1),
        {
          valueFlags: new Set(["provider", "ttl", "help-message", "viewer", "listen", "assets-dir"]),
        },
        "assistance open",
      );
      if (!parsed.ok) return parsed;
      const provider = parsed.values.get("provider");
      if (provider !== undefined && !VALID_PROVIDERS.has(provider)) {
        return { ok: false, reason: "assistance open --provider must be a supported provider." };
      }
      const ttlRaw = parsed.values.get("ttl");
      if (ttlRaw !== undefined && parseStrictInt(ttlRaw, 60, 900) === null) {
        return { ok: false, reason: "assistance open --ttl must be 60-900 seconds." };
      }
      const helpMessage = parsed.values.get("help-message");
      if (helpMessage !== undefined && !isValidEntityToken(helpMessage)) {
        return { ok: false, reason: "assistance open --help-message must be a valid message ID." };
      }
      const viewer = parsed.values.get("viewer");
      if (viewer !== undefined && viewer !== "browser" && viewer !== "native") {
        return { ok: false, reason: "assistance open --viewer must be browser or native." };
      }
      const listen = parsed.values.get("listen");
      if (listen !== undefined && !isValidLoopbackAddress(listen)) {
        return { ok: false, reason: "assistance open --listen must bind to loopback (127.0.0.1 or localhost)." };
      }
      const assetsDir = parsed.values.get("assets-dir");
      if (assetsDir !== undefined && !isValidAbsolutePath(assetsDir)) {
        return { ok: false, reason: "assistance open --assets-dir must be an absolute path." };
      }
      const canonical = ["assistance", "open", grantId];
      if (provider !== undefined) canonical.push("--provider", provider);
      if (ttlRaw !== undefined) canonical.push("--ttl", String(Number.parseInt(ttlRaw, 10)));
      if (helpMessage !== undefined) canonical.push("--help-message", helpMessage);
      if (viewer !== undefined) canonical.push("--viewer", viewer);
      if (listen !== undefined) canonical.push("--listen", listen);
      if (assetsDir !== undefined) canonical.push("--assets-dir", assetsDir);
      return { ok: true, args: canonical };
    }

    case "providerLogin": {
      const parsed = parseStrictFlags(
        tail,
        {
          valueFlags: new Set(["provider"]),
          boolFlags: new Set(["oauth", "gemini-api-key", "clear-api-key"]),
        },
        "provider login",
      );
      if (!parsed.ok) return parsed;
      const provider = parsed.values.get("provider");
      if (provider !== undefined && !VALID_PROVIDERS.has(provider)) {
        return { ok: false, reason: "provider login --provider must be codex, copilot, antigravity, or local." };
      }
      const useOAuth = parsed.bools.get("oauth") === true;
      const useGeminiKey = parsed.bools.get("gemini-api-key") === true;
      const clearApiKey = parsed.bools.get("clear-api-key") === true;
      if ((useOAuth || useGeminiKey || clearApiKey) && provider !== undefined && provider !== "antigravity") {
        return {
          ok: false,
          reason: "--gemini-api-key, --oauth, and --clear-api-key apply to --provider antigravity only.",
        };
      }
      const canonical = ["provider", "login"];
      if (provider !== undefined) canonical.push("--provider", provider);
      if (useOAuth) canonical.push("--oauth");
      if (useGeminiKey) canonical.push("--gemini-api-key");
      if (clearApiKey) canonical.push("--clear-api-key");
      return { ok: true, args: canonical };
    }

    case "providerInstall": {
      const parsed = parseStrictFlags(
        tail,
        {
          valueFlags: new Set(["provider", "version"]),
        },
        "provider install",
      );
      if (!parsed.ok) return parsed;
      const provider = parsed.values.get("provider");
      if (provider !== undefined && !INSTALLABLE_PROVIDERS.has(provider)) {
        return { ok: false, reason: "provider install --provider must be codex, copilot, or antigravity." };
      }
      const version = parsed.values.get("version");
      if (!version) {
        return {
          ok: false,
          reason: "provider install requires --version; use provider update for latest.",
        };
      }
      if (!isValidProviderVersion(version)) {
        return {
          ok: false,
          reason: "provider install --version must be an exact semantic version (for example, 1.2.3).",
        };
      }
      const canonical = ["provider", "install"];
      if (provider !== undefined) canonical.push("--provider", provider);
      canonical.push("--version", version);
      return { ok: true, args: canonical };
    }

    case "providerUpdate": {
      const parsed = parseStrictFlags(
        tail,
        {
          valueFlags: new Set(["provider"]),
        },
        "provider update",
      );
      if (!parsed.ok) return parsed;
      const provider = parsed.values.get("provider");
      if (provider !== undefined && !INSTALLABLE_PROVIDERS.has(provider)) {
        return { ok: false, reason: "provider update --provider must be codex, copilot, or antigravity." };
      }
      const canonical = ["provider", "update"];
      if (provider !== undefined) canonical.push("--provider", provider);
      return { ok: true, args: canonical };
    }

    case "localModelInit": {
      const parsed = parseStrictFlags(
        tail,
        {
          valueFlags: new Set(["model", "quantization", "reason"]),
          boolFlags: new Set(["quantized", "set-preference"]),
        },
        "local-model init",
      );
      if (!parsed.ok) return parsed;
      const model = parsed.values.get("model");
      if (model !== undefined && model.startsWith("-")) {
        return { ok: false, reason: "local-model init --model must be a valid model name." };
      }
      const quantization = parsed.values.get("quantization");
      if (quantization !== undefined && !VALID_QUANTIZATIONS.has(quantization)) {
        return { ok: false, reason: "local-model init --quantization must be auto, q4_K_M, q8_0, or bf16." };
      }
      const reason = parsed.values.get("reason");
      if (reason !== undefined && reason.startsWith("-")) {
        return { ok: false, reason: "local-model init --reason must not start with '-'." };
      }
      const canonical = ["local-model", "init"];
      if (model !== undefined) canonical.push("--model", model);
      if (parsed.bools.get("quantized")) canonical.push("--quantized");
      if (quantization !== undefined) canonical.push("--quantization", quantization);
      if (parsed.bools.get("set-preference")) canonical.push("--set-preference");
      if (reason !== undefined) canonical.push("--reason", reason);
      return { ok: true, args: canonical };
    }

    case "sessionOpen":
      return {
        ok: false,
        reason: "Command 'session open' is not supported for web terminal launch.",
      };
  }
}

export function resolveCliCommand(mutation: Mutation): CliCommandResolution {
  const rawBody = mutation.body;
  if (rawBody !== undefined && !isPlainRecord(rawBody)) {
    return {
      status: "denied",
      code: "invalid",
      httpStatus: 400,
      reason: "CLI command body must be a JSON object.",
    };
  }
  const body = (rawBody ?? {}) as Record<string, unknown>;
  const overrideKey = findBodyIdentityOverrideKey(body);
  if (overrideKey) {
    return {
      status: "denied",
      code: "permission-denied",
      httpStatus: 403,
      reason: `CLI command does not allow '${overrideKey}' overrides outside the connected account.`,
    };
  }
  for (const key of Object.keys(body)) {
    if (key !== "arguments" && key !== "input") {
      return {
        status: "denied",
        code: "invalid",
        httpStatus: 400,
        reason: `CLI command body does not support field '${key}'.`,
      };
    }
  }
  const scanned = scanArgumentList(body.arguments, "CLI command");
  if (!scanned.ok) {
    return {
      status: "denied",
      code: scanned.code,
      httpStatus: scanned.httpStatus,
      reason: scanned.reason,
    };
  }
  const args = scanned.args;

  const hasInput = body.input !== undefined;
  let inputObj: JSONObject | undefined;
  if (hasInput) {
    const parsedInput = asObject(body.input as JSONObject);
    if (!parsedInput) {
      return {
        status: "denied",
        code: "invalid",
        httpStatus: 400,
        reason: "CLI command input must be a JSON object.",
      };
    }
    inputObj = parsedInput;
  }

  // Protected human-terminal flows must stay in their approved terminal flow, never /api/mutate.
  const protectedMeta = resolveProtectedTerminalMetadata(args);
  if (protectedMeta) {
    return {
      status: "protected_terminal",
      commandKind: protectedMeta.commandKind,
      founderOnly: protectedMeta.founderOnly,
      allowedInAiMode: protectedMeta.allowedInAiMode,
      sheet: protectedMeta.sheet,
      reason: "This action requires the app's explicit protected human terminal, never captured JSON.",
    };
  }

  if (args.length < 2) {
    return {
      status: "denied",
      code: "invalid",
      httpStatus: 400,
      reason: `Unsupported CLI mutation command '${args.join(" ")}'.`,
    };
  }

  const twoWord = `${args[0]} ${args[1]}`;

  // local-model init: with positional target ID -> remote typed localModelInit; otherwise local protected terminal.
  if (twoWord === "local-model init") {
    if (args.length === 3 && isValidEntityToken(args[2])) {
      return {
        status: "mutation",
        mutation: {
          kind: "localModelInit",
          target: args[2],
          body: inputObj ?? {},
          revision: mutation.revision,
        },
      };
    }
    if (args.length === 2 || args[2].startsWith("-")) {
      return {
        status: "protected_terminal",
        commandKind: "localModelInit",
        founderOnly: true,
        allowedInAiMode: true,
        sheet: "providers",
        reason: "Local model initialization requires the app's explicit protected human terminal.",
      };
    }
    return {
      status: "denied",
      code: "invalid",
      httpStatus: 400,
      reason: "Unsupported local-model init arguments.",
    };
  }

  // agent diagnose <agentId> --refresh -> typed diagnosticRefresh (read-only diagnose belongs on /api/query)
  if (twoWord === "agent diagnose") {
    if (hasInput) {
      return {
        status: "denied",
        code: "invalid",
        httpStatus: 400,
        reason: "Command 'agent diagnose --refresh' does not accept stdin input.",
      };
    }
    if (args.length === 4 && isValidEntityToken(args[2]) && args[3] === "--refresh") {
      return {
        status: "mutation",
        mutation: {
          kind: "diagnosticRefresh",
          target: args[2],
          revision: mutation.revision,
        },
      };
    }
    return {
      status: "denied",
      code: "invalid",
      httpStatus: 400,
      reason: "Only 'agent diagnose <agent_id> --refresh' is supported as a mutation; use /api/query for read-only diagnostics.",
    };
  }

  // workspace bind --path <abs> [--allow-tools]
  if (twoWord === "workspace bind") {
    if (hasInput) {
      return {
        status: "denied",
        code: "invalid",
        httpStatus: 400,
        reason: "Command 'workspace bind' does not accept stdin input.",
      };
    }
    const parsed = parseStrictFlags(
      args.slice(2),
      { valueFlags: new Set(["path"]), boolFlags: new Set(["allow-tools"]) },
      "workspace bind",
    );
    if (!parsed.ok) {
      return { status: "denied", code: "invalid", httpStatus: 400, reason: parsed.reason };
    }
    const wsPath = parsed.values.get("path");
    if (!isValidAbsolutePath(wsPath)) {
      return {
        status: "denied",
        code: "invalid",
        httpStatus: 400,
        reason: "Workspace binding requires an absolute folder path.",
      };
    }
    const allowTools = parsed.bools.has("allow-tools")
      ? parsed.bools.get("allow-tools") === true
      : false;
    return {
      status: "mutation",
      mutation: {
        kind: "workspaceBind",
        body: { path: wsPath, allow_tools: allowTools },
        revision: mutation.revision,
      },
    };
  }

  // file downloaded <fileId> [--path <abs>]
  if (twoWord === "file downloaded") {
    const fileId = args[2];
    if (!isValidEntityToken(fileId)) {
      return {
        status: "denied",
        code: "invalid",
        httpStatus: 400,
        reason: "Command 'file downloaded' requires a valid file ID before flags.",
      };
    }
    const parsed = parseStrictFlags(
      args.slice(3),
      { valueFlags: new Set(["path"]) },
      "file downloaded",
    );
    if (!parsed.ok) {
      return { status: "denied", code: "invalid", httpStatus: 400, reason: parsed.reason };
    }
    const localFilePath = parsed.values.get("path");
    if (localFilePath !== undefined && !isValidAbsolutePath(localFilePath)) {
      return {
        status: "denied",
        code: "invalid",
        httpStatus: 400,
        reason: "Command 'file downloaded' --path must be an absolute path.",
      };
    }
    return {
      status: "mutation",
      mutation: {
        kind: "fileDownloaded",
        target: fileId,
        localFilePath,
        body: inputObj ?? {},
        revision: mutation.revision,
      },
    };
  }

  // Simple target-only no-stdin commands (message read, room message-read, workspace enable/disable)
  const noStdinKind = NO_STDIN_TARGET_COMMANDS[twoWord];
  if (noStdinKind) {
    if (hasInput) {
      return {
        status: "denied",
        code: "invalid",
        httpStatus: 400,
        reason: `Command '${twoWord}' does not accept stdin input.`,
      };
    }
    if (args.length !== 3 || !isValidEntityToken(args[2])) {
      return {
        status: "denied",
        code: "invalid",
        httpStatus: 400,
        reason: `Command '${twoWord}' requires exactly one valid target ID.`,
      };
    }
    return {
      status: "mutation",
      mutation: {
        kind: noStdinKind,
        target: args[2],
        revision: mutation.revision,
      },
    };
  }

  // Standard stdin JSON typed mutations
  const stdinSpec = STDIN_CLI_COMMANDS[twoWord];
  if (stdinSpec) {
    if (stdinSpec.needsTarget) {
      if (args.length !== 3 || !isValidEntityToken(args[2])) {
        return {
          status: "denied",
          code: "invalid",
          httpStatus: 400,
          reason: `Command '${twoWord}' requires exactly one valid target ID and no extra CLI flags.`,
        };
      }
      return {
        status: "mutation",
        mutation: {
          kind: stdinSpec.kind,
          target: args[2],
          body: inputObj ?? {},
          revision: mutation.revision,
        },
      };
    }
    if (args.length !== 2) {
      return {
        status: "denied",
        code: "invalid",
        httpStatus: 400,
        reason: `Command '${twoWord}' does not accept extra positional arguments or flags.`,
      };
    }
    return {
      status: "mutation",
      mutation: {
        kind: stdinSpec.kind,
        body: inputObj ?? {},
        revision: mutation.revision,
      },
    };
  }

  return {
    status: "denied",
    code: "invalid",
    httpStatus: 400,
    reason: `Unsupported CLI mutation command '${twoWord}'.`,
  };
}

export function checkTerminalLaunchPolicy(
  actor: AgentSnapshot | undefined,
  rawBody: unknown,
  options?: { preview?: boolean },
): TerminalPolicyCheckResult {
  if (!actor) {
    return {
      allowed: false,
      code: "prerequisite",
      status: 400,
      reason: "Connect to Foundation before opening a protected terminal.",
    };
  }
  if (!actor.active) {
    return {
      allowed: false,
      code: "permission-denied",
      status: 403,
      reason: "The current agent account is not active.",
    };
  }
  if (!isPlainRecord(rawBody)) {
    return {
      allowed: false,
      code: "invalid",
      status: 400,
      reason: "Protected terminal request body must be a JSON object.",
    };
  }
  const overrideKey = findBodyIdentityOverrideKey(rawBody);
  if (overrideKey) {
    return {
      allowed: false,
      code: "permission-denied",
      status: 403,
      reason: `Protected terminal does not allow '${overrideKey}' overrides outside the connected account.`,
    };
  }
  if (rawBody.preview !== undefined) {
    if (typeof rawBody.preview !== "boolean") {
      return {
        allowed: false,
        code: "invalid",
        status: 400,
        reason: "Protected terminal preview flag must be a boolean.",
      };
    }
    if (options?.preview !== undefined && rawBody.preview !== options.preview) {
      return {
        allowed: false,
        code: "permission-denied",
        status: 403,
        reason: "Protected terminal preview mode conflicts with the active connection.",
      };
    }
  }
  if (rawBody.title !== undefined && typeof rawBody.title !== "string") {
    return {
      allowed: false,
      code: "invalid",
      status: 400,
      reason: "Protected terminal title must be a string.",
    };
  }
  const title =
    typeof rawBody.title === "string" && rawBody.title.trim()
      ? rawBody.title.trim()
      : "Protected Terminal";

  const scanned = scanArgumentList(rawBody.args, "Protected terminal");
  if (!scanned.ok) {
    return {
      allowed: false,
      code: scanned.code,
      status: scanned.httpStatus,
      reason: scanned.reason,
    };
  }
  const args = scanned.args;

  let meta = resolveProtectedTerminalMetadata(args);
  if (!meta && args.length >= 2 && args[0] === "local-model" && args[1] === "init") {
    meta = {
      commandKind: "localModelInit",
      founderOnly: true,
      allowedInAiMode: true,
      sheet: "providers",
    };
  }
  if (!meta || meta.commandKind === "sessionOpen") {
    return {
      allowed: false,
      code: "invalid",
      status: 400,
      reason: `Unsupported protected terminal command '${args.slice(0, 2).join(" ")}'.`,
    };
  }

  if (meta.founderOnly && !actor.founder) {
    return {
      allowed: false,
      code: "permission-denied",
      status: 403,
      reason: "Only an authenticated Founder can open this protected terminal flow.",
    };
  }
  if (!meta.allowedInAiMode && actor.mode !== "manual") {
    return {
      allowed: false,
      code: "permission-denied",
      status: 403,
      reason:
        "Opening this protected terminal requires authoritative Manual mode. Switch to Manual mode first.",
    };
  }

  const validated = validateProtectedTerminalArguments(meta.commandKind, args);
  if (!validated.ok) {
    return {
      allowed: false,
      code: "invalid",
      status: 400,
      reason: validated.reason,
    };
  }

  return {
    allowed: true,
    title,
    args: validated.args,
    commandKind: meta.commandKind,
  };
}
