import type { ChatProviderId } from "./types.js";

export type InstallableProviderId = Exclude<ChatProviderId, "local">;

export const VALID_PROVIDERS: ReadonlySet<string> = new Set([
  "codex",
  "copilot",
  "antigravity",
  "local",
]);

export const INSTALLABLE_PROVIDERS: ReadonlySet<string> = new Set([
  "codex",
  "copilot",
  "antigravity",
]);

// Matches fdn's exact semantic provider version requirement (internal/provider/provider.go).
export const PROVIDER_VERSION_PATTERN =
  /^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]*[a-zA-Z0-9])?(?:\+[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/;

export function isValidProviderVersion(value: string | undefined): value is string {
  return Boolean(value && PROVIDER_VERSION_PATTERN.test(value));
}

export type ProviderSetupAction =
  | { provider: "local"; action: "init" }
  | { provider: InstallableProviderId; action: "update" }
  | { provider: InstallableProviderId; action: "install"; version: string }
  | { provider: ChatProviderId; action: "login"; oauth?: boolean };

export interface ProviderSetupLaunchSpec {
  title: string;
  subtitle: string;
  command: string[];
  provider: ChatProviderId;
  instructions: string[];
}

export type ProviderSetupBuildResult =
  | { ok: true; launch: ProviderSetupLaunchSpec }
  | { ok: false; error: string };

const PROTECTED_SUBTITLE =
  "Protected interactive PTY · Credentials never enter JSON or transcripts";

export function buildProviderSetupLaunch(
  request: ProviderSetupAction,
): ProviderSetupBuildResult {
  switch (request.action) {
    case "init": {
      if (request.provider !== "local") {
        return {
          ok: false,
          error: "local-model init applies to the local provider only.",
        };
      }
      return {
        ok: true,
        launch: {
          title: "Initialize Local Ollama Model",
          subtitle: PROTECTED_SUBTITLE,
          command: ["local-model", "init"],
          provider: "local",
          instructions: [
            "Initialize or reverify the local Ollama model directly in this terminal.",
            "Once finished, close to refresh provider readiness.",
          ],
        },
      };
    }

    case "update": {
      if (!INSTALLABLE_PROVIDERS.has(request.provider)) {
        return {
          ok: false,
          error: "Only codex, copilot, and antigravity support provider update.",
        };
      }
      return {
        ok: true,
        launch: {
          title: `Update ${request.provider} CLI (latest)`,
          subtitle: PROTECTED_SUBTITLE,
          command: ["provider", "update", "--provider", request.provider],
          provider: request.provider,
          instructions: [
            "Resolves and installs the latest release via agent-cli provider update.",
            "Once finished, close to refresh provider readiness.",
          ],
        },
      };
    }

    case "install": {
      if (!INSTALLABLE_PROVIDERS.has(request.provider)) {
        return {
          ok: false,
          error: "Only codex, copilot, and antigravity support provider install.",
        };
      }
      const version = request.version.trim();
      if (!version) {
        return {
          ok: false,
          error:
            "Explicit install requires a version (for example, 1.2.3). Use Install / Update latest for the latest release.",
        };
      }
      if (!isValidProviderVersion(version)) {
        return {
          ok: false,
          error:
            "Provider version must be an exact semantic version (for example, 1.2.3). Use Install / Update latest for the latest release.",
        };
      }
      return {
        ok: true,
        launch: {
          title: `Install ${request.provider} CLI ${version}`,
          subtitle: PROTECTED_SUBTITLE,
          command: ["provider", "install", "--provider", request.provider, "--version", version],
          provider: request.provider,
          instructions: [
            `Installs ${request.provider} ${version} via agent-cli provider install --version.`,
            "Once finished, close to refresh provider readiness.",
          ],
        },
      };
    }

    case "login": {
      if (!VALID_PROVIDERS.has(request.provider)) {
        return {
          ok: false,
          error: "Unsupported provider for login.",
        };
      }
      if (request.oauth === true) {
        if (request.provider !== "antigravity") {
          return {
            ok: false,
            error: "--oauth applies to antigravity only.",
          };
        }
        return {
          ok: true,
          launch: {
            title: "Protected Sign-In · antigravity (Google OAuth)",
            subtitle: PROTECTED_SUBTITLE,
            command: ["provider", "login", "--provider", "antigravity", "--oauth"],
            provider: "antigravity",
            instructions: [
              "Complete Antigravity Google OAuth sign-in directly in this terminal.",
              "Once finished, close to automatically refresh authenticated model options.",
            ],
          },
        };
      }
      return {
        ok: true,
        launch: {
          title: `Protected Sign-In · ${request.provider}`,
          subtitle: PROTECTED_SUBTITLE,
          command: ["provider", "login", "--provider", request.provider],
          provider: request.provider,
          instructions: [
            "Complete authentication directly in this terminal.",
            "Once finished, close to automatically refresh authenticated model options.",
          ],
        },
      };
    }
  }
}
