import { describe, expect, it } from "vitest";
import { parseFounderDevice, resolveFounderDeviceState } from "../shared/founderDevice";
import {
  checkTerminalLaunchPolicy,
  isIdentityChangingCommand,
  resolveCliCommand,
} from "../shared/commandPolicy";
import type { AgentSnapshot, JSONObject } from "../shared/types";

describe("Founder device authoritative state resolution", () => {
  it("resolves known server device states with distinct tones", () => {
    expect(resolveFounderDeviceState({ state: "active" })).toEqual({
      state: "active",
      label: "active",
      tone: "accent",
      known: true,
    });
    expect(resolveFounderDeviceState({ state: "pending" })).toEqual({
      state: "pending",
      label: "pending",
      tone: "orange",
      known: true,
    });
    expect(resolveFounderDeviceState({ state: "provisioned" })).toEqual({
      state: "provisioned",
      label: "provisioned",
      tone: "blue",
      known: true,
    });
    expect(resolveFounderDeviceState({ state: "restore-pending" })).toEqual({
      state: "restore-pending",
      label: "restore-pending",
      tone: "orange",
      known: true,
    });
    expect(resolveFounderDeviceState({ state: "restore_pending" })).toEqual({
      state: "restore-pending",
      label: "restore-pending",
      tone: "orange",
      known: true,
    });
    expect(resolveFounderDeviceState({ state: "revoked" })).toEqual({
      state: "revoked",
      label: "revoked",
      tone: "red",
      known: true,
    });
    expect(resolveFounderDeviceState({ state: "banned" })).toEqual({
      state: "banned",
      label: "banned",
      tone: "red",
      known: true,
    });
  });

  it("prioritizes authoritative state over active boolean, including pending with active=false", () => {
    expect(resolveFounderDeviceState({ state: "pending", active: false })).toEqual({
      state: "pending",
      label: "pending",
      tone: "orange",
      known: true,
    });
    expect(resolveFounderDeviceState({ state: " PENDING ", active: false })).toEqual({
      state: "pending",
      label: "pending",
      tone: "orange",
      known: true,
    });
    expect(resolveFounderDeviceState({ state: "active", active: false })).toEqual({
      state: "active",
      label: "active",
      tone: "accent",
      known: true,
    });
    expect(resolveFounderDeviceState({ state: "revoked", active: true })).toEqual({
      state: "revoked",
      label: "revoked",
      tone: "red",
      known: true,
    });
  });

  it("never implies revocation for missing, blank, invalid, or unrecognized states", () => {
    const payloads: JSONObject[] = [
      { active: false },
      {},
      { state: "", active: false },
      { state: "   ", active: true },
      { state: "unknown", active: false },
      { state: 123, active: true },
      { state: false, active: false },
    ];
    for (const payload of payloads) {
      const resolved = resolveFounderDeviceState(payload);
      expect(resolved).toEqual({
        state: "unknown",
        label: "unknown",
        tone: "neutral",
        known: false,
      });
      expect(resolved.label).not.toBe("revoked");
      expect(resolved.tone).not.toBe("red");
    }

    for (const customState of ["quarantined", "migrating", "failed", "constructor"]) {
      const resolved = resolveFounderDeviceState({ state: customState, active: false });
      expect(resolved).toEqual({
        state: customState,
        label: customState,
        tone: "neutral",
        known: false,
      });
      expect(resolved.label).not.toBe("revoked");
      expect(resolved.tone).not.toBe("red");
    }
  });

  it("supports legacy active=true payloads only when state is absent or null", () => {
    expect(resolveFounderDeviceState({ active: true })).toEqual({
      state: "active",
      label: "active",
      tone: "accent",
      known: true,
    });
    expect(resolveFounderDeviceState({ state: null, active: true })).toEqual({
      state: "active",
      label: "active",
      tone: "accent",
      known: true,
    });
  });

  it("parses primary and enrolled Founder device identifiers and generations", () => {
    const primary = parseFounderDevice({
      agent_id: "agent_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      device_id: "",
      device_name: "Founder Primary",
      generation: 1,
      state: "active",
    });
    expect(primary).toEqual({
      id: "agent_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      name: "Founder Primary",
      generation: 1,
      status: { state: "active", label: "active", tone: "accent", known: true },
    });

    const pending = parseFounderDevice({
      agent_id: "agent_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      device_id: "device_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      device_name: "Founder Travel Laptop",
      generation: 1,
      state: "pending",
      active: false,
    });
    expect(pending).toEqual({
      id: "device_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      name: "Founder Travel Laptop",
      generation: 1,
      status: { state: "pending", label: "pending", tone: "orange", known: true },
    });
  });

  it("keeps device enrollment and revocation permissions denied via web CLI and protected terminals", () => {
    const founderActor: AgentSnapshot = {
      raw: {
        id: "agent_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        name: "Founder",
        mode: "manual",
        founder: true,
        active: true,
      },
      id: "agent_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      name: "Founder",
      mode: "manual",
      revision: 1,
      founder: true,
      active: true,
    };

    expect(isIdentityChangingCommand(["device", "register"])).toBe(true);
    expect(isIdentityChangingCommand(["device", "revoke", "device_1"])).toBe(true);

    const registerRes = resolveCliCommand({
      kind: "cliCommand",
      body: { arguments: ["device", "register"] },
    });
    expect(registerRes.status).toBe("denied");
    if (registerRes.status === "denied") {
      expect(registerRes.code).toBe("permission-denied");
      expect(registerRes.httpStatus).toBe(403);
    }

    const revokeRes = resolveCliCommand({
      kind: "cliCommand",
      body: { arguments: ["device", "revoke", "device_1"] },
    });
    expect(revokeRes.status).toBe("denied");
    if (revokeRes.status === "denied") {
      expect(revokeRes.code).toBe("permission-denied");
      expect(revokeRes.httpStatus).toBe(403);
    }

    const termRegister = checkTerminalLaunchPolicy(founderActor, {
      title: "Register device",
      args: ["device", "register"],
    });
    expect(termRegister.allowed).toBe(false);
    if (!termRegister.allowed) {
      expect(termRegister.code).toBe("permission-denied");
      expect(termRegister.status).toBe(403);
    }

    const termRevoke = checkTerminalLaunchPolicy(founderActor, {
      title: "Revoke device",
      args: ["device", "revoke", "device_1"],
    });
    expect(termRevoke.allowed).toBe(false);
    if (!termRevoke.allowed) {
      expect(termRevoke.code).toBe("permission-denied");
      expect(termRevoke.status).toBe(403);
    }
  });
});
