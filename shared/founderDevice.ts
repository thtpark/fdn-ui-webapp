import type { JSONObject, JSONValue } from "./types.js";
import { asBool, asNumber, asString } from "./types.js";

export type StateBadgeTone = "accent" | "blue" | "orange" | "red" | "neutral";

export type KnownFounderDeviceState =
  | "active"
  | "pending"
  | "provisioned"
  | "restore-pending"
  | "revoked"
  | "banned";

export interface ResolvedFounderDeviceState {
  state: string;
  label: string;
  tone: StateBadgeTone;
  known: boolean;
}

export interface FounderDeviceSummary {
  id: string;
  name: string;
  generation: number;
  status: ResolvedFounderDeviceState;
}

const KNOWN_DEVICE_STATES: Record<
  string,
  { state: KnownFounderDeviceState; label: string; tone: StateBadgeTone }
> = {
  active: { state: "active", label: "active", tone: "accent" },
  pending: { state: "pending", label: "pending", tone: "orange" },
  provisioned: { state: "provisioned", label: "provisioned", tone: "blue" },
  "restore-pending": { state: "restore-pending", label: "restore-pending", tone: "orange" },
  restore_pending: { state: "restore-pending", label: "restore-pending", tone: "orange" },
  revoked: { state: "revoked", label: "revoked", tone: "red" },
  banned: { state: "banned", label: "banned", tone: "red" },
};

function nonEmptyString(value: JSONValue | undefined): string | undefined {
  const raw = asString(value);
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function resolveFounderDeviceState(device: JSONObject): ResolvedFounderDeviceState {
  const rawState = asString(device.state);
  if (rawState !== undefined) {
    const collapsed = rawState.trim().replace(/\s+/g, " ");
    if (!collapsed) {
      return { state: "unknown", label: "unknown", tone: "neutral", known: false };
    }
    const lower = collapsed.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(KNOWN_DEVICE_STATES, lower)) {
      const known = KNOWN_DEVICE_STATES[lower];
      return { ...known, known: true };
    }
    if (lower === "unknown") {
      return { state: "unknown", label: "unknown", tone: "neutral", known: false };
    }
    return {
      state: collapsed,
      label: collapsed,
      tone: "neutral",
      known: false,
    };
  }

  // Only treat legacy active=true payloads with an omitted/null state as active.
  // active=false or non-string/missing state must never imply revocation.
  if (
    (device.state === undefined || device.state === null) &&
    asBool(device.active) === true
  ) {
    return { ...KNOWN_DEVICE_STATES.active, known: true };
  }

  return { state: "unknown", label: "unknown", tone: "neutral", known: false };
}

export function parseFounderDevice(device: JSONObject): FounderDeviceSummary {
  const id =
    nonEmptyString(device.device_id) ??
    nonEmptyString(device.id) ??
    nonEmptyString(device.agent_id) ??
    "";
  const name =
    nonEmptyString(device.device_name) ??
    nonEmptyString(device.name) ??
    id;
  const generation = asNumber(device.generation) ?? 1;
  return {
    id,
    name,
    generation,
    status: resolveFounderDeviceState(device),
  };
}
