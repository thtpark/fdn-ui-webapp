import React from "react";
import { KeyRound, Monitor, Stethoscope, Terminal, X } from "lucide-react";
import type { HumanHelpRequest } from "@shared/types";
import { createVncOperationId } from "@shared/vncInputState";
import { useApp } from "../state/AppContext";

export const HumanHelpModal: React.FC<{ request: HumanHelpRequest }> = ({ request }) => {
  const { closeHumanHelp, navigate, openEditor, openProtectedTerminal, isFounder } = useApp();

  const openSession = (mode: "tmux" | "vnc") => {
    closeHumanHelp();
    openProtectedTerminal({
      title: `${mode === "vnc" ? "Screen Session (VNC)" : "Terminal Session (tmux)"} · ${request.agentName}`,
      subtitle: "Protected 5-minute Founder session · Credentials stay out of transcripts",
      mode: mode === "vnc" ? "vnc" : "pty",
      command: ["share", "open", request.agentId, "--mode", mode],
      operationId: createVncOperationId("ui_share"),
      targetAgentId: request.agentId,
      targetAgentName: request.agentName,
      sessionPurpose: "sharing",
      instructions: [
        "Viewing does not require Manual mode; task/retry authority and input handoff remain separate.",
        "Clipboard sharing is disabled in the embedded loopback VNC viewer.",
      ],
    });
  };

  return (
    <div className="modal-backdrop" onClick={closeHumanHelp}>
      <div className="modal-panel" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <strong>Help {request.agentName}</strong>
          <button type="button" className="btn btn-sm btn-ghost" onClick={closeHumanHelp}>
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          <p className="small muted" style={{ margin: 0 }}>
            Explicit role-authorized assistance controls for <strong>{request.agentName}</strong>.
            These actions verify live scope and grant authority rather than parsing commands from message text.
          </p>

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
            <button type="button" className="card" style={{ cursor: "pointer", textAlign: "left" }} onClick={() => openSession("tmux")}>
              <div className="row" style={{ fontWeight: 600 }}>
                <Terminal size={16} /> View selected terminal
              </div>
              <div className="small muted" style={{ marginTop: 4 }}>
                Open a protected tmux terminal session inside Foundation.
              </div>
            </button>

            <button type="button" className="card" style={{ cursor: "pointer", textAlign: "left" }} onClick={() => openSession("vnc")}>
              <div className="row" style={{ fontWeight: 600 }}>
                <Monitor size={16} /> View selected screen (VNC)
              </div>
              <div className="small muted" style={{ marginTop: 4 }}>
                Open bundled loopback noVNC viewer for an advertised display.
              </div>
            </button>

            <button
              type="button"
              className="card"
              style={{ cursor: "pointer", textAlign: "left" }}
              onClick={() => {
                closeHumanHelp();
                navigate("diagnostics", { diagnosticsAgentId: request.agentId });
              }}
            >
              <div className="row" style={{ fontWeight: 600 }}>
                <Stethoscope size={16} /> Agent diagnostics
              </div>
              <div className="small muted" style={{ marginTop: 4 }}>
                Inspect health, component problems, clocks, and recovery controls.
              </div>
            </button>

            {isFounder && (
              <button
                type="button"
                className="card"
                style={{ cursor: "pointer", textAlign: "left" }}
                onClick={() => {
                  closeHumanHelp();
                  openEditor({
                    kind: "signInRequest",
                    target: request.agentId,
                    contextTitle: request.agentName,
                    initial: { provider: request.provider ?? "copilot" },
                  });
                }}
              >
                <div className="row" style={{ fontWeight: 600 }}>
                  <KeyRound size={16} /> Request fresh sign-in
                </div>
                <div className="small muted" style={{ marginTop: 4 }}>
                  Send a reviewed 15-minute protected sign-in request (Codex / Copilot / Antigravity CLI).
                </div>
              </button>
            )}
          </div>
        </div>

        <div className="modal-footer">
          <button type="button" className="btn" onClick={closeHumanHelp}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
};
