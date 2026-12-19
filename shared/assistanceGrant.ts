import type { CLIFailure, JSONObject } from "./types.js";
import { asArray, asBool, asNumber, asObject, asString } from "./types.js";

export const MAX_ASSISTANCE_DURATION_SECONDS = 86400;
export const MIN_DELEGATE_DURATION_SECONDS = 1;
export const MAX_ASSISTANCE_REASON_BYTES = 8192;

export const ASSISTANCE_PURPOSES = ["authentication", "terminal", "sharing"] as const;
export type AssistancePurpose = (typeof ASSISTANCE_PURPOSES)[number];

export const ASSISTANCE_MODES = ["tmux", "vnc", "both"] as const;
export type AssistanceMode = (typeof ASSISTANCE_MODES)[number];

export const ASSISTANCE_PROVIDERS = ["codex", "copilot", "antigravity", "local"] as const;
export type AssistanceProvider = (typeof ASSISTANCE_PROVIDERS)[number];

export const ASSISTANCE_GRANT_ALLOWED_FIELDS = new Set<string>([
  "requester_id",
  "target_id",
  "project_id",
  "mode",
  "purpose",
  "provider",
  "reason",
  "screen_id",
  "application_id",
  "desktop_fallback",
  "duration_seconds",
]);

const ASSISTANCE_REVOKE_ALLOWED_FIELDS = new Set<string>(["reason"]);
const SAFE_SCREEN_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export interface PublishedScreen {
  id: string;
  name: string;
  scope: "screen" | "desktop";
  width?: number;
  height?: number;
  primary?: boolean;
  applications: string[];
  agentId?: string;
}

export interface AssistanceGrantDraft {
  requesterId: string;
  targetId: string;
  purpose: AssistancePurpose;
  mode: AssistanceMode;
  provider?: string;
  projectId?: string;
  reason: string;
  durationSeconds?: string | number | null;
  screenId?: string;
  applicationId?: string;
  desktopFallback?: boolean;
}

export interface AssistanceGrantPayload {
  requester_id: string;
  target_id: string;
  mode: AssistanceMode;
  purpose: AssistancePurpose;
  reason: string;
  project_id?: string;
  provider?: AssistanceProvider;
  screen_id?: string;
  application_id?: string;
  desktop_fallback?: boolean;
  duration_seconds?: number;
}

export interface AssistanceGrantValidationContext {
  requesterAgent?: JSONObject;
  targetAgent?: JSONObject;
  targetScreens?: PublishedScreen[];
  projects?: JSONObject[];
}

export type AssistanceGrantBuildResult =
  | { ok: true; payload: AssistanceGrantPayload }
  | { ok: false; error: string };

function invalidError(message: string): Error & CLIFailure {
  return Object.assign(new Error(message), {
    code: "invalid",
    message,
    retryable: false,
  });
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

function isValidEntityId(value: string): boolean {
  return value.length > 0 && !value.startsWith("-") && !value.includes("\0") && !/\s/.test(value);
}

function isValidScreenOrAppId(value: string): boolean {
  return SAFE_SCREEN_ID_PATTERN.test(value);
}

function normalizeScreenEntry(raw: JSONObject, fallbackAgentId?: string): PublishedScreen | null {
  const id = asString(raw.id)?.trim();
  if (!id) return null;
  const scopeRaw = asString(raw.scope);
  const scope: "screen" | "desktop" = scopeRaw === "desktop" ? "desktop" : "screen";
  const applications = (asArray(raw.applications) ?? [])
    .map((item) => asString(item)?.trim() ?? "")
    .filter(Boolean);
  return {
    id,
    name: asString(raw.name)?.trim() || id,
    scope,
    width: asNumber(raw.width),
    height: asNumber(raw.height),
    primary: asBool(raw.primary),
    applications,
    agentId: asString(raw.agent_id) ?? asString(raw.target_id) ?? fallbackAgentId,
  };
}

export function getAgentPublishedScreens(
  targetAgent: JSONObject | undefined,
  screensFallback: JSONObject[] = [],
): PublishedScreen[] {
  const targetId = asString(targetAgent?.id);
  const embedded = asArray(targetAgent?.screens);
  if (embedded && embedded.length > 0) {
    const parsed: PublishedScreen[] = [];
    for (const item of embedded) {
      const obj = asObject(item);
      if (!obj || asBool(obj.headless) === true) continue;
      const screen = normalizeScreenEntry(obj, targetId);
      if (screen) parsed.push(screen);
    }
    return parsed;
  }
  if (!targetId) return [];
  const parsed: PublishedScreen[] = [];
  for (const raw of screensFallback) {
    const owner = asString(raw.agent_id) ?? asString(raw.target_id);
    if (owner !== targetId || asBool(raw.headless) === true) continue;
    const screen = normalizeScreenEntry(raw, targetId);
    if (screen) parsed.push(screen);
  }
  return parsed;
}

export function collectAdvertisedScreens(
  agents: JSONObject[],
  screensFallback: JSONObject[] = [],
): Array<PublishedScreen & { agentId: string; headless: boolean }> {
  const seen = new Set<string>();
  const result: Array<PublishedScreen & { agentId: string; headless: boolean }> = [];

  for (const agent of agents) {
    const agentId = asString(agent.id);
    if (!agentId) continue;
    for (const item of asArray(agent.screens) ?? []) {
      const obj = asObject(item);
      if (!obj) continue;
      const screen = normalizeScreenEntry(obj, agentId);
      if (!screen) continue;
      const key = `${agentId}:${screen.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      result.push({ ...screen, agentId, headless: asBool(obj.headless) === true });
    }
  }

  for (const raw of screensFallback) {
    const agentId = asString(raw.agent_id) ?? asString(raw.target_id) ?? "";
    const screen = normalizeScreenEntry(raw, agentId);
    if (!screen) continue;
    const key = `${agentId}:${screen.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ ...screen, agentId, headless: asBool(raw.headless) === true });
  }

  return result;
}

export function parseDurationInput(
  raw: string | number | null | undefined,
): { ok: true; value?: number; explicitlyProvided: boolean } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, value: undefined, explicitlyProvided: false };
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "") {
      return { ok: true, value: undefined, explicitlyProvided: false };
    }
    if (!/^-?\d+$/.test(trimmed)) {
      return {
        ok: false,
        error: "Duration must be a whole number of seconds between 1 and 86400.",
      };
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed)) {
      return {
        ok: false,
        error: "Duration must be between 1 and 86400 seconds.",
      };
    }
    return { ok: true, value: parsed, explicitlyProvided: true };
  }
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw)) {
      return {
        ok: false,
        error: "Duration must be a whole number of seconds between 1 and 86400.",
      };
    }
    return { ok: true, value: raw, explicitlyProvided: true };
  }
  return {
    ok: false,
    error: "Duration must be a whole number of seconds between 1 and 86400.",
  };
}

export function assistanceGrantPayloadToJSON(payload: AssistanceGrantPayload): JSONObject {
  const out: JSONObject = {
    requester_id: payload.requester_id,
    target_id: payload.target_id,
    mode: payload.mode,
    purpose: payload.purpose,
    reason: payload.reason,
  };
  if (payload.project_id) out.project_id = payload.project_id;
  if (payload.provider) out.provider = payload.provider;
  if (payload.screen_id) out.screen_id = payload.screen_id;
  if (payload.application_id) out.application_id = payload.application_id;
  if (payload.desktop_fallback === true) out.desktop_fallback = true;
  if (payload.duration_seconds !== undefined) out.duration_seconds = payload.duration_seconds;
  return out;
}

export function buildAssistanceGrantPayload(
  draft: AssistanceGrantDraft,
  context: AssistanceGrantValidationContext = {},
): AssistanceGrantBuildResult {
  const requesterId = draft.requesterId.trim();
  if (!isValidEntityId(requesterId)) {
    return { ok: false, error: "Select a valid requester agent." };
  }
  const targetId = draft.targetId.trim();
  if (!isValidEntityId(targetId)) {
    return { ok: false, error: "Select a valid target agent." };
  }

  const purpose = draft.purpose;
  if (!ASSISTANCE_PURPOSES.includes(purpose)) {
    return { ok: false, error: "Choose authentication, terminal, or sharing purpose." };
  }

  const mode = draft.mode;
  const allowedModes: readonly AssistanceMode[] =
    purpose === "sharing" ? ["tmux", "vnc", "both"] : ["tmux", "vnc"];
  if (!allowedModes.includes(mode)) {
    return {
      ok: false,
      error:
        purpose === "sharing"
          ? "Sharing approvals require tmux, vnc, or both mode."
          : "Assistance mode must be tmux or vnc.",
    };
  }

  const reason = draft.reason.trim();
  if (!reason || reason.includes("\0") || utf8ByteLength(reason) > MAX_ASSISTANCE_REASON_BYTES) {
    return {
      ok: false,
      error: "Provide a non-blank reason (at most 8192 bytes, no NUL bytes).",
    };
  }

  const requesterIsFounder =
    context.requesterAgent !== undefined ? asBool(context.requesterAgent.founder) === true : undefined;

  if (purpose === "sharing") {
    if (requesterIsFounder === true || requesterId === targetId) {
      return {
        ok: false,
        error:
          "Sharing approvals are for a different non-Founder delegate; Founder already has role-based viewing.",
      };
    }
  }

  const parsedDuration = parseDurationInput(draft.durationSeconds);
  if (!parsedDuration.ok) {
    return parsedDuration;
  }

  const payload: AssistanceGrantPayload = {
    requester_id: requesterId,
    target_id: targetId,
    mode,
    purpose,
    reason,
  };

  if (purpose === "sharing") {
    if (
      parsedDuration.value === undefined ||
      parsedDuration.value < MIN_DELEGATE_DURATION_SECONDS ||
      parsedDuration.value > MAX_ASSISTANCE_DURATION_SECONDS
    ) {
      return {
        ok: false,
        error: "Sharing approvals require a fixed duration between 1 and 86400 seconds.",
      };
    }
    payload.duration_seconds = parsedDuration.value;
  } else if (requesterIsFounder === false) {
    if (
      parsedDuration.value === undefined ||
      parsedDuration.value < MIN_DELEGATE_DURATION_SECONDS ||
      parsedDuration.value > MAX_ASSISTANCE_DURATION_SECONDS
    ) {
      return {
        ok: false,
        error: "Delegate assistance grants require a fixed duration between 1 and 86400 seconds.",
      };
    }
    payload.duration_seconds = parsedDuration.value;
  } else if (parsedDuration.explicitlyProvided) {
    if (
      parsedDuration.value === undefined ||
      parsedDuration.value < MIN_DELEGATE_DURATION_SECONDS ||
      parsedDuration.value > MAX_ASSISTANCE_DURATION_SECONDS
    ) {
      return {
        ok: false,
        error:
          "Enter a fixed duration between 1 and 86400 seconds, or leave blank for Founder until revoked.",
      };
    }
    payload.duration_seconds = parsedDuration.value;
  }

  const projectId = (draft.projectId ?? "").trim();
  if (projectId) {
    if (!isValidEntityId(projectId)) {
      return { ok: false, error: "Choose a valid project scope." };
    }
    if (context.projects) {
      const project = context.projects.find((p) => asString(p.id) === projectId);
      if (!project) {
        return { ok: false, error: "Selected project was not found." };
      }
      if (asBool(project.archived) === true) {
        return { ok: false, error: "Cannot scope an assistance grant to an archived project." };
      }
    }
    payload.project_id = projectId;
  }

  if (purpose === "authentication") {
    const provider = (draft.provider ?? "").trim();
    if (provider) {
      if (!ASSISTANCE_PROVIDERS.includes(provider as AssistanceProvider)) {
        return {
          ok: false,
          error: "Provider restriction requires a supported authentication provider.",
        };
      }
      payload.provider = provider as AssistanceProvider;
    }
  }

  if (purpose === "sharing") {
    if ((mode === "vnc" || mode === "both") && draft.desktopFallback === true) {
      payload.desktop_fallback = true;
    }
  } else if (mode === "vnc") {
    const screenId = (draft.screenId ?? "").trim();
    if (!screenId) {
      return {
        ok: false,
        error: "VNC assistance requires a currently published screen on the target agent.",
      };
    }
    if (!isValidScreenOrAppId(screenId)) {
      return { ok: false, error: "VNC screen ID must be a safe public identifier." };
    }
    const appId = (draft.applicationId ?? "").trim();
    if (appId && !isValidScreenOrAppId(appId)) {
      return { ok: false, error: "VNC application ID must be a safe public identifier." };
    }
    if (context.targetScreens) {
      const selected = context.targetScreens.find((s) => s.id === screenId);
      if (!selected) {
        return {
          ok: false,
          error: "Selected screen is not currently published on the target agent.",
        };
      }
      if (selected.scope === "desktop") {
        if (draft.desktopFallback !== true) {
          return {
            ok: false,
            error: "Whole-desktop displays require explicit desktop fallback authorization.",
          };
        }
        payload.desktop_fallback = true;
      } else if (draft.desktopFallback === true) {
        return {
          ok: false,
          error: "Screen-only displays cannot enable whole-desktop fallback.",
        };
      }
      if (appId && !selected.applications.includes(appId)) {
        return {
          ok: false,
          error: "Selected application is not advertised on the chosen screen.",
        };
      }
    } else if (draft.desktopFallback === true) {
      payload.desktop_fallback = true;
    }
    payload.screen_id = screenId;
    if (appId) {
      payload.application_id = appId;
    }
  }

  return { ok: true, payload };
}

export function validateAssistanceGrantBody(
  body: JSONObject,
  context: AssistanceGrantValidationContext = {},
): AssistanceGrantPayload {
  const unknownKeys = Object.keys(body).filter(
    (key) => body[key] !== undefined && !ASSISTANCE_GRANT_ALLOWED_FIELDS.has(key),
  );
  if (unknownKeys.length > 0) {
    throw invalidError(`Unsupported assistance grant field(s): ${unknownKeys.join(", ")}.`);
  }

  const requesterId = asString(body.requester_id)?.trim() ?? "";
  if (!isValidEntityId(requesterId)) {
    throw invalidError("Assistance grant requires a valid requester_id.");
  }

  const targetId = asString(body.target_id)?.trim() ?? "";
  if (!isValidEntityId(targetId)) {
    throw invalidError("Assistance grant requires a valid target_id.");
  }

  const purposeRaw = asString(body.purpose)?.trim() || "authentication";
  if (!ASSISTANCE_PURPOSES.includes(purposeRaw as AssistancePurpose)) {
    throw invalidError("Assistance purpose must be authentication, terminal, or sharing.");
  }
  const purpose = purposeRaw as AssistancePurpose;

  const modeRaw = asString(body.mode)?.trim() ?? "";
  const allowedModes: readonly AssistanceMode[] =
    purpose === "sharing" ? ["tmux", "vnc", "both"] : ["tmux", "vnc"];
  if (!allowedModes.includes(modeRaw as AssistanceMode)) {
    throw invalidError(
      purpose === "sharing"
        ? "Sharing approval requires tmux, vnc, or both mode."
        : "Assistance mode must be tmux or vnc.",
    );
  }
  const mode = modeRaw as AssistanceMode;

  const reasonRaw = asString(body.reason);
  if (
    reasonRaw === undefined ||
    reasonRaw.trim() === "" ||
    reasonRaw.includes("\0") ||
    utf8ByteLength(reasonRaw) > MAX_ASSISTANCE_REASON_BYTES
  ) {
    throw invalidError("Assistance authorization reason is empty, too long, or contains a NUL byte.");
  }
  const reason = reasonRaw.trim();

  if (body.provider !== undefined && typeof body.provider !== "string") {
    throw invalidError("Assistance provider must be a string.");
  }
  const provider = asString(body.provider)?.trim() ?? "";
  if (provider && (purpose !== "authentication" || !ASSISTANCE_PROVIDERS.includes(provider as AssistanceProvider))) {
    throw invalidError("Provider restriction requires a supported authentication provider.");
  }

  if (body.project_id !== undefined && typeof body.project_id !== "string") {
    throw invalidError("Assistance project_id must be a string.");
  }
  const projectId = asString(body.project_id)?.trim() ?? "";
  if (projectId && !isValidEntityId(projectId)) {
    throw invalidError("Assistance project_id must be a valid project ID.");
  }

  if (body.screen_id !== undefined && typeof body.screen_id !== "string") {
    throw invalidError("Assistance screen_id must be a string.");
  }
  if (body.application_id !== undefined && typeof body.application_id !== "string") {
    throw invalidError("Assistance application_id must be a string.");
  }
  if (body.desktop_fallback !== undefined && typeof body.desktop_fallback !== "boolean") {
    throw invalidError("Assistance desktop_fallback must be a boolean.");
  }
  const screenId = asString(body.screen_id)?.trim() ?? "";
  const applicationId = asString(body.application_id)?.trim() ?? "";
  const desktopFallback = body.desktop_fallback === true;

  if (purpose === "sharing") {
    if (screenId || applicationId) {
      throw invalidError("Sharing approvals cannot set screen_id or application_id; resources remain target-selected.");
    }
  } else if (mode === "tmux") {
    if (screenId || applicationId || desktopFallback) {
      throw invalidError("tmux assistance cannot select a screen, application, or desktop fallback.");
    }
  } else if (mode === "vnc") {
    if (!screenId) {
      throw invalidError("VNC requires a currently published screen and explicit screen-bound authorization.");
    }
    if (!isValidScreenOrAppId(screenId) || (applicationId && !isValidScreenOrAppId(applicationId))) {
      throw invalidError("VNC screen and application must be safe public identifiers.");
    }
  }

  const requesterIsFounder =
    context.requesterAgent !== undefined ? asBool(context.requesterAgent.founder) === true : undefined;

  if (purpose === "sharing" && (requesterIsFounder === true || requesterId === targetId)) {
    throw invalidError(
      "Sharing approvals are for a different delegate; Founder has current role-based viewing.",
    );
  }

  let durationSeconds: number | undefined;
  if (body.duration_seconds !== undefined) {
    if (typeof body.duration_seconds !== "number" || !Number.isSafeInteger(body.duration_seconds)) {
      throw invalidError("Assistance duration_seconds must be an integer between 0 and 86400.");
    }
    if (body.duration_seconds < 0 || body.duration_seconds > MAX_ASSISTANCE_DURATION_SECONDS) {
      throw invalidError("Assistance duration cannot be negative or exceed 86400 seconds (24 hours).");
    }
    if (body.duration_seconds > 0) {
      durationSeconds = body.duration_seconds;
    }
  }

  if (purpose === "sharing" && (durationSeconds === undefined || durationSeconds < MIN_DELEGATE_DURATION_SECONDS)) {
    throw invalidError("Sharing approval requires 1-86400 seconds.");
  }
  if (
    purpose !== "sharing" &&
    requesterIsFounder === false &&
    (durationSeconds === undefined || durationSeconds < MIN_DELEGATE_DURATION_SECONDS)
  ) {
    throw invalidError("Delegate assistance needs an explicit 1-86400 second Founder approval.");
  }

  if (purpose !== "sharing" && mode === "vnc" && context.targetScreens) {
    const selected = context.targetScreens.find((s) => s.id === screenId);
    if (!selected) {
      throw invalidError("Selected screen is not currently published.");
    }
    if (desktopFallback !== (selected.scope === "desktop")) {
      throw invalidError(
        "Whole-desktop sharing requires explicit desktop fallback authorization; screen-only scope cannot change.",
      );
    }
    if (applicationId && !selected.applications.includes(applicationId)) {
      throw invalidError("Application is not available on the selected screen.");
    }
  }

  const payload: AssistanceGrantPayload = {
    requester_id: requesterId,
    target_id: targetId,
    mode,
    purpose,
    reason,
  };
  if (projectId) payload.project_id = projectId;
  if (provider) payload.provider = provider as AssistanceProvider;
  if (screenId) payload.screen_id = screenId;
  if (applicationId) payload.application_id = applicationId;
  if (desktopFallback) payload.desktop_fallback = true;
  if (durationSeconds !== undefined) payload.duration_seconds = durationSeconds;
  return payload;
}

export function validateAssistanceRevokeBody(body: JSONObject): { reason: string } {
  const unknownKeys = Object.keys(body).filter(
    (key) => body[key] !== undefined && !ASSISTANCE_REVOKE_ALLOWED_FIELDS.has(key),
  );
  if (unknownKeys.length > 0) {
    throw invalidError(`Unsupported assistance revoke field(s): ${unknownKeys.join(", ")}.`);
  }
  const reasonRaw = asString(body.reason);
  if (
    reasonRaw === undefined ||
    reasonRaw.trim() === "" ||
    reasonRaw.includes("\0") ||
    utf8ByteLength(reasonRaw) > MAX_ASSISTANCE_REASON_BYTES
  ) {
    throw invalidError("Revocation reason is empty, too long, or contains a NUL byte.");
  }
  return { reason: reasonRaw.trim() };
}
