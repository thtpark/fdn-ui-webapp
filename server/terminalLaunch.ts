import type { CLIFailure, ConnectionSettings } from "../shared/types.js";
import {
  buildTerminalArguments,
  isValidAbsoluteCliPath,
  normalizeAbsolutePosixPath,
  validateSettings,
} from "../shared/commands.js";
import { isValidConfigurationPath, isValidExecutablePath } from "./cliDiscovery.js";

export interface TerminalConnectionState {
  connected: boolean;
  preview: boolean;
  activeSettings?: ConnectionSettings;
}

export interface ResolvedTerminalLaunch {
  title: string;
  executable: string;
  configuration: string;
  args: string[];
  preview: boolean;
}

function invalidFailure(message: string): CLIFailure {
  return { code: "invalid", message, retryable: false };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateLiveConnectionSettings(settings: ConnectionSettings): void {
  try {
    validateSettings(settings);
  } catch (err) {
    throw invalidFailure(err instanceof Error ? err.message : String(err));
  }
  if (!isValidExecutablePath(settings.executable)) {
    throw invalidFailure(
      "The configured agent-cli executable does not exist or is not executable.",
    );
  }
  if (settings.configuration !== "" && !isValidConfigurationPath(settings.configuration)) {
    throw invalidFailure(
      "The explicit CLI configuration path does not exist or is not a readable file.",
    );
  }
}

export function resolveTerminalLaunch(
  rawBody: unknown,
  state: TerminalConnectionState,
): ResolvedTerminalLaunch {
  if (!isPlainObject(rawBody)) {
    throw invalidFailure("Protected terminal request body must be a JSON object.");
  }

  if (rawBody.title !== undefined && typeof rawBody.title !== "string") {
    throw invalidFailure("Protected terminal title must be a string.");
  }
  const title =
    typeof rawBody.title === "string" && rawBody.title ? rawBody.title : "Protected Terminal";

  let rawArgs: string[] = [];
  if (rawBody.args !== undefined) {
    if (
      !Array.isArray(rawBody.args) ||
      rawBody.args.some((item) => typeof item !== "string" || item.includes("\0"))
    ) {
      throw invalidFailure("Protected terminal args must be an array of valid strings.");
    }
    rawArgs = rawBody.args;
  }

  if (rawBody.env !== undefined) {
    throw invalidFailure("Protected terminal does not allow environment overrides.");
  }

  const effectivePreview = state.preview || !state.connected;
  if (rawBody.preview !== undefined) {
    if (typeof rawBody.preview !== "boolean") {
      throw invalidFailure("Protected terminal preview flag must be a boolean.");
    }
    if (rawBody.preview !== effectivePreview) {
      throw invalidFailure(
        "Protected terminal preview mode conflicts with the active connection state.",
      );
    }
  }

  const executableOverrides: string[] = [];
  const configOverrides: string[] = [];

  if (rawBody.executable !== undefined) {
    if (typeof rawBody.executable !== "string") {
      throw invalidFailure("Protected terminal executable override must be a string.");
    }
    executableOverrides.push(rawBody.executable);
  }
  if (rawBody.configuration !== undefined) {
    if (typeof rawBody.configuration !== "string") {
      throw invalidFailure("Protected terminal configuration override must be a string.");
    }
    configOverrides.push(rawBody.configuration);
  }
  if (rawBody.config !== undefined) {
    if (typeof rawBody.config !== "string") {
      throw invalidFailure("Protected terminal config override must be a string.");
    }
    configOverrides.push(rawBody.config);
  }
  if (rawBody.settings !== undefined) {
    if (!isPlainObject(rawBody.settings)) {
      throw invalidFailure("Protected terminal settings override must be an object.");
    }
    if (rawBody.settings.executable !== undefined) {
      if (typeof rawBody.settings.executable !== "string") {
        throw invalidFailure("Protected terminal settings.executable must be a string.");
      }
      executableOverrides.push(rawBody.settings.executable);
    }
    if (rawBody.settings.configuration !== undefined) {
      if (typeof rawBody.settings.configuration !== "string") {
        throw invalidFailure("Protected terminal settings.configuration must be a string.");
      }
      configOverrides.push(rawBody.settings.configuration);
    }
    if (rawBody.settings.config !== undefined) {
      if (typeof rawBody.settings.config !== "string") {
        throw invalidFailure("Protected terminal settings.config must be a string.");
      }
      configOverrides.push(rawBody.settings.config);
    }
  }

  if (effectivePreview) {
    for (const execOverride of executableOverrides) {
      if (execOverride !== "agent-cli") {
        throw invalidFailure(
          "Protected terminal cannot override the CLI executable in preview or disconnected mode.",
        );
      }
    }
    for (const cfgOverride of configOverrides) {
      if (cfgOverride !== "") {
        throw invalidFailure(
          "Protected terminal cannot override CLI configuration in preview or disconnected mode.",
        );
      }
    }
    let resolvedArgs: string[];
    try {
      resolvedArgs = buildTerminalArguments(null, rawArgs);
    } catch (err) {
      throw invalidFailure(err instanceof Error ? err.message : String(err));
    }
    return {
      title,
      executable: "agent-cli",
      configuration: "",
      args: resolvedArgs,
      preview: true,
    };
  }

  if (!state.activeSettings) {
    throw invalidFailure(
      "No active CLI connection settings are available for protected terminal launch.",
    );
  }
  validateLiveConnectionSettings(state.activeSettings);

  const normalizedExec = normalizeAbsolutePosixPath(state.activeSettings.executable);
  for (const execOverride of executableOverrides) {
    if (!isValidAbsoluteCliPath(execOverride)) {
      throw invalidFailure("Protected terminal executable override must be an absolute path.");
    }
    if (normalizeAbsolutePosixPath(execOverride) !== normalizedExec) {
      throw invalidFailure(
        "Protected terminal executable override conflicts with the active CLI connection.",
      );
    }
  }

  const activeConfig = state.activeSettings.configuration;
  const normalizedConfig = activeConfig ? normalizeAbsolutePosixPath(activeConfig) : "";
  for (const cfgOverride of configOverrides) {
    if (!activeConfig) {
      if (cfgOverride !== "") {
        throw invalidFailure(
          "Protected terminal configuration override conflicts with the active CLI default configuration.",
        );
      }
      continue;
    }
    if (!cfgOverride) {
      throw invalidFailure(
        "Protected terminal configuration override cannot clear the active explicit CLI configuration.",
      );
    }
    if (!isValidAbsoluteCliPath(cfgOverride)) {
      throw invalidFailure(
        "Protected terminal configuration override must be a valid absolute path.",
      );
    }
    if (normalizeAbsolutePosixPath(cfgOverride) !== normalizedConfig) {
      throw invalidFailure(
        "Protected terminal configuration override conflicts with the active CLI configuration.",
      );
    }
  }

  let resolvedArgs: string[];
  try {
    resolvedArgs = buildTerminalArguments(state.activeSettings, rawArgs);
  } catch (err) {
    throw invalidFailure(err instanceof Error ? err.message : String(err));
  }

  return {
    title,
    executable: state.activeSettings.executable,
    configuration: state.activeSettings.configuration,
    args: resolvedArgs,
    preview: false,
  };
}
