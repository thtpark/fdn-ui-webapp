import React, { useEffect, useRef, useState } from "react";
import { Monitor, Shield, Terminal as TerminalIcon, X } from "lucide-react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import type { ProtectedTerminalRequest } from "@shared/types";
import { api } from "../api/client";
import { useApp } from "../state/AppContext";
import { ErrorNotice } from "./Common";

export const ProtectedTerminalModal: React.FC<{ request: ProtectedTerminalRequest }> = ({
  request,
}) => {
  const { closeProtectedTerminal, refreshChatProviders } = useApp();
  const termContainerRef = useRef<HTMLDivElement | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [vncUrl, setVncUrl] = useState<string | null>(request.vncUrl ?? null);
  const [exitedCode, setExitedCode] = useState<number | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const [inputGranted, setInputGranted] = useState(false);

  useEffect(() => {
    let active = true;
    let ws: WebSocket | null = null;
    let term: Terminal | null = null;
    let openedId: string | null = null;
    setOpenError(null);

    (async () => {
      try {
        const res = await api.openTerminal(request.title, request.command);
        if (!active) {
          void api.closeTerminal(res.session.id);
          return;
        }
        openedId = res.session.id;
        setSessionId(openedId);

        if (termContainerRef.current) {
          term = new Terminal({
            fontFamily: 'ui-monospace, SFMono-Regular, "Ubuntu Mono", Menlo, monospace',
            fontSize: 13,
            cursorBlink: true,
            theme: {
              background: "#141022",
              foreground: "#ece8fa",
              cursor: "#a694e3",
            },
          });
          const fit = new FitAddon();
          term.loadAddon(fit);
          term.open(termContainerRef.current);
          fit.fit();
        }

        const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
        ws = new WebSocket(`${protocol}//${window.location.host}/ws/terminal/${encodeURIComponent(openedId)}`);
        ws.onmessage = (ev) => {
          try {
            const msg = JSON.parse(String(ev.data)) as {
              type: string;
              data?: string;
              code?: number;
              url?: string;
            };
            if (msg.type === "output" && msg.data) {
              term?.write(msg.data);
            } else if (msg.type === "vnc" && msg.url) {
              setVncUrl(msg.url);
            } else if (msg.type === "exit") {
              setExitedCode(msg.code ?? 0);
            }
          } catch {
            // Ignore malformed frame
          }
        };

        term?.onData((data) => {
          if (ws && ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ type: "input", data }));
          }
        });
      } catch (err) {
        if (!active) return;
        const message = err instanceof Error ? err.message : String(err);
        setOpenError(message);
        term?.writeln(`Error opening protected session: ${message}`);
      }
    })();

    return () => {
      active = false;
      ws?.close();
      term?.dispose();
      if (openedId) {
        void api.closeTerminal(openedId).catch(() => {});
      }
    };
  }, [request]);

  const handleClose = () => {
    if (sessionId) {
      void api.closeTerminal(sessionId).catch(() => {});
    }
    void refreshChatProviders();
    closeProtectedTerminal();
  };

  return (
    <div className="modal-backdrop">
      <div className="modal-panel wide">
        <div className="modal-header">
          <div className="row">
            {request.mode === "vnc" ? <Monitor size={18} /> : <TerminalIcon size={18} />}
            <div>
              <strong>{request.title}</strong>
              {request.subtitle && <div className="small muted">{request.subtitle}</div>}
            </div>
          </div>
          <div className="row">
            {request.mode === "vnc" && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setInputGranted((v) => !v)}
              >
                {inputGranted ? "Release input" : "Request input"}
              </button>
            )}
            <button type="button" className="btn btn-sm btn-danger" onClick={handleClose}>
              <X size={14} /> Stop &amp; Close
            </button>
          </div>
        </div>

        <div className="modal-body" style={{ gap: 10 }}>
          <div className="row small muted" style={{ padding: "8px 12px", borderRadius: 8, background: "var(--bg-elevated)" }}>
            <Shield size={14} />
            <span>
              Protected human surface · Loopback-only · No credentials, screenshots, or transcripts are logged or sent to AI models.
            </span>
          </div>

          {request.instructions && request.instructions.length > 0 && (
            <ul className="small muted" style={{ margin: 0, paddingLeft: 18 }}>
              {request.instructions.map((line, i) => (
                <li key={i}>{line}</li>
              ))}
            </ul>
          )}

          {openError && <ErrorNotice message={openError} />}

          {request.mode === "vnc" && vncUrl && (
            <div style={{ border: "1px solid var(--border)", borderRadius: 10, overflow: "hidden", height: 420 }}>
              <iframe
                title="Foundation Loopback noVNC Viewer"
                src={vncUrl}
                sandbox="allow-scripts allow-same-origin"
                style={{ width: "100%", height: "100%", border: "none", background: "#000" }}
              />
            </div>
          )}

          <div
            ref={termContainerRef}
            style={{
              height: request.mode === "vnc" && vncUrl ? 180 : 380,
              background: "#141022",
              borderRadius: 10,
              padding: 8,
              overflow: "hidden",
            }}
          />
        </div>

        <div className="modal-footer">
          {exitedCode !== null && (
            <span className="small muted" style={{ marginRight: "auto" }}>
              Session finished (exit code {exitedCode})
            </span>
          )}
          <button type="button" className="btn btn-primary" onClick={handleClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
};
