import React, { useState } from "react";
import { ShieldCheck, Terminal, X } from "lucide-react";
import { getManualWriteEligibility } from "@shared/writePolicy";
import { useApp } from "../state/AppContext";
import { ErrorNotice } from "./Common";

export const AgentAdditionModal: React.FC = () => {
  const { setShowAgentAddition, openProtectedTerminal, snapshot, writing } = useApp();
  const writeEligibility = getManualWriteEligibility(snapshot, {
    actionLabel: "Adding an agent",
    requireFounder: true,
  });
  const [name, setName] = useState("");
  const [host, setHost] = useState("");
  const [port, setPort] = useState("22");
  const [user, setUser] = useState("");
  const [identityFile, setIdentityFile] = useState("");
  const [viaFoundation, setViaFoundation] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const pickKey = async () => {
    const picked = await window.foundationDesktop?.pickFile({ title: "Select SSH private key" });
    if (picked) setIdentityFile(picked);
  };

  const handleLaunch = () => {
    setError(null);
    const portNum = Number.parseInt(port, 10);
    if (!name.trim() || !host.trim() || !user.trim() || !portNum || portNum < 1 || portNum > 65535) {
      setError("Provide a valid agent name, literal IP/host, non-root SSH username, and port.");
      return;
    }
    if (user.trim() === "root") {
      setError("Root SSH onboarding is disallowed. Use an existing non-root user account.");
      return;
    }
    if (!confirmed) {
      setError("Confirm authorization before launching the protected SSH terminal.");
      return;
    }
    const args = [
      "agent",
      "add",
      "--host",
      host.trim(),
      "--user",
      user.trim(),
      "--name",
      name.trim(),
      "--port",
      String(portNum),
    ];
    if (identityFile.trim()) {
      args.push("--identity-file", identityFile.trim());
    }
    if (viaFoundation) {
      args.push("--via-foundation");
    }
    setShowAgentAddition(false);
    openProtectedTerminal({
      title: `Install & Enroll Agent · ${name.trim()}`,
      subtitle: viaFoundation
        ? `Foundation-relayed SSH to ${user.trim()}@${host.trim()}:${portNum}`
        : `Direct SSH to ${user.trim()}@${host.trim()}:${portNum}`,
      mode: "pty",
      command: args,
      instructions: [
        "Password/passphrase and SSH host-key verification occur strictly inside this protected terminal.",
        "No sudo is used, existing Foundation state is never adopted, and fresh target keys are generated locally on the worker.",
      ],
    });
  };

  return (
    <div className="modal-backdrop" onClick={() => setShowAgentAddition(false)}>
      <div className="modal-panel" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div className="row">
            <ShieldCheck size={18} />
            <strong>Add Agent (Protected SSH Enrollment)</strong>
          </div>
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            onClick={() => setShowAgentAddition(false)}
          >
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          {!writeEligibility.eligible && writeEligibility.reason && (
            <ErrorNotice message={writeEligibility.reason} />
          )}
          {error && <ErrorNotice message={error} />}

          <div className="row" style={{ gap: 12 }}>
            <div className="field-group" style={{ flex: 1 }}>
              <label className="field-label">Agent name</label>
              <input
                className="input"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Vega"
              />
            </div>
            <div className="field-group" style={{ flex: 1 }}>
              <label className="field-label">Target literal IP</label>
              <input
                className="input"
                value={host}
                onChange={(e) => setHost(e.target.value)}
                placeholder="10.0.0.42"
              />
            </div>
          </div>

          <div className="row" style={{ gap: 12 }}>
            <div className="field-group" style={{ flex: 2 }}>
              <label className="field-label">Existing non-root SSH username</label>
              <input
                className="input"
                value={user}
                onChange={(e) => setUser(e.target.value)}
                placeholder="ubuntu"
              />
            </div>
            <div className="field-group" style={{ flex: 1 }}>
              <label className="field-label">SSH port</label>
              <input
                className="input"
                value={port}
                onChange={(e) => setPort(e.target.value)}
              />
            </div>
          </div>

          <div className="field-group">
            <label className="field-label">Optional SSH private key path</label>
            <div className="row">
              <input
                className="input"
                value={identityFile}
                onChange={(e) => setIdentityFile(e.target.value)}
                placeholder="/home/user/.ssh/id_ed25519"
              />
              {window.foundationDesktop && (
                <button type="button" className="btn" onClick={() => void pickKey()}>
                  Choose...
                </button>
              )}
            </div>
          </div>

          <label className="row small" style={{ padding: 10, borderRadius: 8, background: "var(--bg-elevated)" }}>
            <input
              type="checkbox"
              checked={viaFoundation}
              onChange={(e) => setViaFoundation(e.target.checked)}
            />
            <div>
              <strong>Connect through Foundation</strong>
              <div className="muted">
                Use Foundation&apos;s authenticated relay when the worker IP is reachable from the Foundation host but not this computer. End-to-end SSH host-key verification remains strict.
              </div>
            </div>
          </label>

          <label className="row small">
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(e) => setConfirmed(e.target.checked)}
            />
            I authorize installing and enrolling this worker without sudo or adopting existing state.
          </label>
        </div>

        <div className="modal-footer">
          <button type="button" className="btn" onClick={() => setShowAgentAddition(false)}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!writeEligibility.eligible || writing}
            onClick={handleLaunch}
          >
            <Terminal size={14} />
            Install &amp; enroll
          </button>
        </div>
      </div>
    </div>
  );
};
