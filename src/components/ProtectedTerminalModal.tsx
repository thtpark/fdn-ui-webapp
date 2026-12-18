import React, { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, Clock, Lock, Monitor, Shield, Terminal as TerminalIcon, X } from "lucide-react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import type { JSONObject, ProtectedTerminalRequest, ReadQuery } from "@shared/types";
import { asNumber, asObject, asString, extractItems } from "@shared/types";
import {
  deriveVncInputState,
  parseVncRequestContext,
  pickFresherSessionRecord,
  resolveVncSessionAndLease,
  type VncConnectionState,
  type VncInputPhase,
} from "@shared/vncInputState";
import { api } from "../api/client";
import { useApp } from "../state/AppContext";

function badgeClassForPhase(phase: VncInputPhase): string {
  switch (phase) {
    case "granted":
      return "badge badge-green";
    case "pending_ack":
      return "badge badge-orange";
    case "denied":
    case "disconnected":
    case "expired":
      return "badge badge-red";
    case "protected_view":
      return "badge badge-accent";
    default:
      return "badge badge-neutral";
  }
}

function badgeIconForPhase(phase: VncInputPhase): React.ReactNode {
  switch (phase) {
    case "granted":
      return <CheckCircle2 size={12} />;
    case "pending_ack":
      return <Clock size={12} />;
    case "denied":
    case "disconnected":
    case "expired":
      return <AlertTriangle size={12} />;
    case "protected_view":
      return <Lock size={12} />;
    default:
      return <Shield size={12} />;
  }
}

function buildLaunchCommand(request: ProtectedTerminalRequest, operationId?: string): string[] {
  const args = request.command ?? [];
  if (!operationId || args.length === 0) return args;
  const hasOpFlag = args.some((a) => a === "--operation-id" || a.startsWith("--operation-id="));
  if (hasOpFlag) return args;
  const group = args[0];
  if (group === "share" || group === "assistance") {
    return ["--operation-id", operationId, ...args];
  }
  return args;
}

export const ProtectedTerminalModal: React.FC<{ request: ProtectedTerminalRequest }> = ({
  request,
}) => {
  const {
    snapshot,
    isFounder,
    getResource,
    loadResource,
    setExtraSubscriptions,
    executeMutation,
    closeProtectedTerminal,
    refreshChatProviders,
  } = useApp();

  const termContainerRef = useRef<HTMLDivElement | null>(null);
  const vncContext = useMemo(() => parseVncRequestContext(request), [request]);
  const isVnc = vncContext.isVnc;

  const [terminalSessionId, setTerminalSessionId] = useState<string | null>(null);
  const [vncUrl, setVncUrl] = useState<string | null>(request.vncUrl ?? null);
  const [exitedCode, setExitedCode] = useState<number | null>(null);
  const [connectionState, setConnectionState] = useState<VncConnectionState>("connecting");
  const [pinnedSessionId, setPinnedSessionId] = useState<string | undefined>(vncContext.sessionId);
  const [trackedLeaseId, setTrackedLeaseId] = useState<string | undefined>(undefined);
  const [actionPending, setActionPending] = useState<"request" | "release" | null>(null);
  const [lastRejection, setLastRejection] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const expiryRefreshedRef = useRef(false);

  // Reset per-request VNC state when a new modal request opens
  useEffect(() => {
    setVncUrl(request.vncUrl ?? null);
    setExitedCode(null);
    setConnectionState("connecting");
    setPinnedSessionId(vncContext.sessionId);
    setTrackedLeaseId(undefined);
    setActionPending(null);
    setLastRejection(null);
    setNowMs(Date.now());
    expiryRefreshedRef.current = false;
  }, [request, vncContext.sessionId]);

  // Open protected terminal/VNC relay subprocess and attach WebSocket
  useEffect(() => {
    let active = true;
    let ws: WebSocket | null = null;
    let term: Terminal | null = null;
    let openedId: string | null = null;

    const launchArgs = buildLaunchCommand(request, vncContext.operationId);

    (async () => {
      try {
        const res = await api.openTerminal(request.title, launchArgs);
        if (!active) {
          void api.closeTerminal(res.session.id);
          return;
        }
        openedId = res.session.id;
        setTerminalSessionId(openedId);
        if (res.session.vncUrl) {
          setVncUrl(res.session.vncUrl);
        }

        if (termContainerRef.current) {
          try {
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
          } catch {
            // Headless/DOM test environments may not implement CanvasRenderingContext2D for xterm
            term = null;
          }
        }

        const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
        ws = new WebSocket(`${protocol}//${window.location.host}/ws/terminal/${encodeURIComponent(openedId)}`);
        ws.onopen = () => {
          if (!active) return;
          setConnectionState((cur) => (cur === "exited" ? "exited" : "connected"));
        };
        if (ws.readyState === WebSocket.OPEN) {
          setConnectionState((cur) => (cur === "exited" ? "exited" : "connected"));
        }
        ws.onerror = () => {
          if (!active) return;
          setConnectionState((cur) => (cur === "exited" ? "exited" : "disconnected"));
        };
        ws.onclose = () => {
          if (!active) return;
          setConnectionState((cur) => (cur === "exited" ? "exited" : "disconnected"));
        };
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
              setConnectionState("exited");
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
        if (active) {
          setConnectionState("disconnected");
        }
        term?.writeln(`Error opening protected session: ${err instanceof Error ? err.message : String(err)}`);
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
  }, [request, vncContext.operationId]);

  const liveVncTracking = isVnc && snapshot.connected && !snapshot.preview;

  // Read live session, lease, and sharing resources from AppContext cache
  const sessionsRes = liveVncTracking ? getResource({ kind: "sessions" }) : undefined;
  const sessionsList = useMemo(
    () => (sessionsRes ? extractItems(sessionsRes.value) : []),
    [sessionsRes],
  );

  const opStatusQuery = useMemo<ReadQuery | null>(() => {
    if (!liveVncTracking || !vncContext.operationId) return null;
    if (vncContext.commandKind === "sharing") {
      return { kind: "sharingStatus", id: vncContext.operationId };
    }
    if (vncContext.commandKind === "assistance") {
      return { kind: "assistanceStatus", id: vncContext.operationId };
    }
    return null;
  }, [liveVncTracking, vncContext.operationId, vncContext.commandKind]);

  const opStatusRes = opStatusQuery ? getResource(opStatusQuery) : undefined;
  const opStatusSession = asObject(opStatusRes?.value) ?? null;

  const directSessionId = vncContext.sessionId ?? pinnedSessionId ?? asString(opStatusSession?.id);
  const directSessionRes =
    liveVncTracking && directSessionId
      ? getResource({ kind: "session", id: directSessionId })
      : undefined;
  const directSessionRecord = pickFresherSessionRecord(
    asObject(directSessionRes?.value) ?? null,
    opStatusSession,
  );
  const directSessionObservedAtMs =
    directSessionRecord === asObject(directSessionRes?.value)
      ? directSessionRes?.loadedAt
      : opStatusRes?.loadedAt;

  const targetAgentId =
    vncContext.targetAgentId ?? asString(directSessionRecord?.target_id);
  const sharingRes =
    liveVncTracking && targetAgentId
      ? getResource({ kind: "sharing", id: targetAgentId })
      : undefined;
  const sharingRecord = asObject(sharingRes?.value) ?? null;

  const sharingSessionsRes =
    liveVncTracking && isFounder && targetAgentId
      ? getResource({ kind: "sharingSessions", id: targetAgentId })
      : undefined;
  const sharingSessionsList = useMemo(
    () => (sharingSessionsRes ? extractItems(sharingSessionsRes.value) : []),
    [sharingSessionsRes],
  );

  const candidateLeaseId =
    asString(directSessionRecord?.input_lease_id) ||
    trackedLeaseId ||
    undefined;
  const directLeaseRes =
    liveVncTracking && candidateLeaseId
      ? getResource({ kind: "session", id: candidateLeaseId })
      : undefined;
  const directLeaseRecord = asObject(directLeaseRes?.value) ?? null;

  const resolved = useMemo(
    () =>
      resolveVncSessionAndLease({
        context: vncContext,
        actorId: snapshot.actor?.id,
        isFounder,
        pinnedSessionId,
        directSession: directSessionRecord,
        directSessionObservedAtMs,
        trackedLeaseId,
        directLease: directLeaseRecord,
        directLeaseObservedAtMs: directLeaseRes?.loadedAt,
        sessionsList,
        sessionsListObservedAtMs: sessionsRes?.loadedAt,
        sharingSessionsList,
        sharingSessionsListObservedAtMs: sharingSessionsRes?.loadedAt,
      }),
    [
      vncContext,
      snapshot.actor?.id,
      isFounder,
      pinnedSessionId,
      directSessionRecord,
      directSessionObservedAtMs,
      trackedLeaseId,
      directLeaseRecord,
      directLeaseRes?.loadedAt,
      sessionsList,
      sessionsRes?.loadedAt,
      sharingSessionsList,
      sharingSessionsRes?.loadedAt,
    ],
  );

  const effectiveSessionId = resolved.sessionId;
  const effectiveLeaseId = resolved.leaseId;
  const effectiveTargetAgentId =
    targetAgentId ?? asString(resolved.session?.target_id);

  // Pin resolved session ID once discovered so terminal transitions stay inspectable via session show
  useEffect(() => {
    if (effectiveSessionId && effectiveSessionId !== pinnedSessionId) {
      setPinnedSessionId(effectiveSessionId);
    }
  }, [effectiveSessionId, pinnedSessionId]);

  // Track the paired sharing-input lease ID whenever the session references one
  useEffect(() => {
    const nextLeaseId = asString(resolved.session?.input_lease_id);
    if (nextLeaseId && nextLeaseId !== trackedLeaseId) {
      setTrackedLeaseId(nextLeaseId);
    }
  }, [resolved.session, trackedLeaseId]);

  const allObservedSessions = useMemo<JSONObject[]>(() => {
    const out: JSONObject[] = [...sessionsList, ...sharingSessionsList];
    if (resolved.session) out.push(resolved.session);
    if (resolved.lease) out.push(resolved.lease);
    return out;
  }, [sessionsList, sharingSessionsList, resolved.session, resolved.lease]);

  const derived = useMemo(
    () =>
      deriveVncInputState({
        request,
        actor: snapshot.actor,
        connected: snapshot.connected,
        preview: snapshot.preview,
        connectionState,
        exitedCode,
        session: resolved.session,
        sessionObservedAtMs: resolved.sessionObservedAtMs,
        sessionError: directSessionRes?.failure ?? null,
        lease: resolved.lease,
        leaseObservedAtMs: resolved.leaseObservedAtMs,
        leaseError: directLeaseRes?.failure ?? null,
        sharing: sharingRecord,
        allSessions: allObservedSessions,
        actionPending,
        lastRejection,
        nowMs,
      }),
    [
      request,
      snapshot.actor,
      snapshot.connected,
      snapshot.preview,
      connectionState,
      exitedCode,
      resolved.session,
      resolved.sessionObservedAtMs,
      directSessionRes?.failure,
      resolved.lease,
      resolved.leaseObservedAtMs,
      directLeaseRes?.failure,
      sharingRecord,
      allObservedSessions,
      actionPending,
      lastRejection,
      nowMs,
    ],
  );

  // Subscribe to real-time observer updates for active VNC session, lease, and sharing protection state
  useEffect(() => {
    if (!liveVncTracking) {
      setExtraSubscriptions([]);
      return;
    }
    const subs: ReadQuery[] = [{ kind: "sessions" }];
    if (effectiveTargetAgentId) {
      subs.push({ kind: "sharing", id: effectiveTargetAgentId });
      if (isFounder) {
        subs.push({ kind: "sharingSessions", id: effectiveTargetAgentId });
      }
    }
    if (effectiveSessionId) {
      subs.push({ kind: "session", id: effectiveSessionId });
    }
    if (effectiveLeaseId) {
      subs.push({ kind: "session", id: effectiveLeaseId });
    }
    setExtraSubscriptions(subs);
    return () => {
      setExtraSubscriptions([]);
    };
  }, [
    liveVncTracking,
    effectiveTargetAgentId,
    isFounder,
    effectiveSessionId,
    effectiveLeaseId,
    setExtraSubscriptions,
  ]);

  // Initial load for VNC session, sharing protection state, and operation status
  useEffect(() => {
    if (!liveVncTracking) return;
    void loadResource({ kind: "sessions" });
    if (opStatusQuery) {
      void loadResource(opStatusQuery);
    }
  }, [liveVncTracking, opStatusQuery, loadResource]);

  useEffect(() => {
    if (!liveVncTracking || !effectiveTargetAgentId) return;
    void loadResource({ kind: "sharing", id: effectiveTargetAgentId });
    if (isFounder) {
      void loadResource({ kind: "sharingSessions", id: effectiveTargetAgentId });
    }
  }, [liveVncTracking, effectiveTargetAgentId, isFounder, loadResource]);

  useEffect(() => {
    if (!liveVncTracking || !effectiveSessionId) return;
    void loadResource({ kind: "session", id: effectiveSessionId });
  }, [liveVncTracking, effectiveSessionId, loadResource]);

  useEffect(() => {
    if (!liveVncTracking || !effectiveLeaseId) return;
    void loadResource({ kind: "session", id: effectiveLeaseId });
  }, [liveVncTracking, effectiveLeaseId, loadResource]);

  // Bounded refresh while waiting for initial session binding, pending target acknowledgement, or cleanup
  const needsStatusPolling =
    liveVncTracking &&
    connectionState === "connected" &&
    (!resolved.session ||
      derived.phase === "pending_ack" ||
      (derived.phase === "unavailable" && Boolean(effectiveLeaseId)));

  useEffect(() => {
    if (!needsStatusPolling) return;
    const intervalMs = derived.phase === "pending_ack" ? 1000 : 1500;
    const timer = setInterval(() => {
      void loadResource({ kind: "sessions" });
      if (opStatusQuery && !effectiveSessionId) {
        void loadResource(opStatusQuery);
      }
      if (effectiveSessionId) {
        void loadResource({ kind: "session", id: effectiveSessionId });
      }
      if (effectiveLeaseId) {
        void loadResource({ kind: "session", id: effectiveLeaseId });
      }
    }, intervalMs);
    return () => clearInterval(timer);
  }, [
    needsStatusPolling,
    derived.phase,
    opStatusQuery,
    effectiveSessionId,
    effectiveLeaseId,
    loadResource,
  ]);

  // Real-time expiry clock ticker whenever session or lease has a finite expires_at
  const sessionExpiresAt = asNumber(resolved.session?.expires_at) ?? 0;
  const leaseExpiresAt = asNumber(resolved.lease?.expires_at) ?? 0;
  const hasFiniteExpiry = (sessionExpiresAt > 0 || leaseExpiresAt > 0) && !derived.expired;

  useEffect(() => {
    if (!isVnc || !hasFiniteExpiry) return;
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => clearInterval(timer);
  }, [isVnc, hasFiniteExpiry]);

  // Sync authoritative server state once when client timer detects expiry
  useEffect(() => {
    if (!liveVncTracking || !derived.expired) {
      expiryRefreshedRef.current = false;
      return;
    }
    if (expiryRefreshedRef.current) return;
    expiryRefreshedRef.current = true;
    void loadResource({ kind: "sessions" });
    if (effectiveSessionId) {
      void loadResource({ kind: "session", id: effectiveSessionId });
    }
    if (effectiveLeaseId) {
      void loadResource({ kind: "session", id: effectiveLeaseId });
    }
  }, [liveVncTracking, derived.expired, effectiveSessionId, effectiveLeaseId, loadResource]);

  const handleVncInputAction = async () => {
    if (!derived.offerInputControl || !derived.action || !derived.action.enabled) return;
    if (!resolved.session || !effectiveSessionId) return;

    const actionKind = derived.action.kind;
    const refreshQueries: ReadQuery[] = [
      { kind: "session", id: effectiveSessionId },
      { kind: "sessions" },
    ];
    if (effectiveTargetAgentId && isFounder) {
      refreshQueries.push({ kind: "sharingSessions", id: effectiveTargetAgentId });
    }

    setLastRejection(null);

    if (actionKind === "request") {
      if (!asString(resolved.session.input_lease_id)) {
        setTrackedLeaseId(undefined);
      }
      setActionPending("request");
      try {
        const res = await executeMutation(
          {
            kind: "sharingInput",
            target: effectiveSessionId,
            revision: asNumber(resolved.session.revision),
            body: { action: "request-input" },
          },
          { refreshQueries },
        );
        if (!res.ok) {
          setLastRejection(res.error ?? "Input request was denied.");
          await Promise.all(refreshQueries.map((q) => loadResource(q)));
        } else {
          const updatedLeaseId = asString(asObject(res.result)?.input_lease_id);
          if (updatedLeaseId) {
            setTrackedLeaseId(updatedLeaseId);
            void loadResource({ kind: "session", id: updatedLeaseId });
          }
        }
      } finally {
        setActionPending(null);
      }
      return;
    }

    if (effectiveLeaseId) {
      refreshQueries.push({ kind: "session", id: effectiveLeaseId });
    }
    setActionPending("release");
    try {
      const res = await executeMutation(
        {
          kind: "sharingReleaseInput",
          target: effectiveSessionId,
          revision: asNumber(resolved.session.revision),
          body: { action: "revoke-input" },
        },
        { refreshQueries },
      );
      if (!res.ok) {
        setLastRejection(res.error ?? "Could not release input lease.");
        await Promise.all(refreshQueries.map((q) => loadResource(q)));
      }
    } finally {
      setActionPending(null);
    }
  };

  const handleClose = () => {
    if (terminalSessionId) {
      void api.closeTerminal(terminalSessionId).catch(() => {});
    }
    setExtraSubscriptions([]);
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
            {isVnc && (
              <span
                className={badgeClassForPhase(derived.phase)}
                data-testid="vnc-input-status-badge"
              >
                {badgeIconForPhase(derived.phase)}
                {derived.badgeText}
              </span>
            )}
            {isVnc && derived.offerInputControl && derived.action && (
              <button
                type="button"
                className={derived.controlGranted ? "btn btn-sm btn-primary" : "btn btn-sm"}
                data-testid="vnc-input-action"
                disabled={!derived.action.enabled}
                title={derived.action.disabledReason}
                aria-describedby={
                  derived.action.disabledReason ? "vnc-input-disabled-reason" : undefined
                }
                onClick={() => void handleVncInputAction()}
              >
                {derived.action.label}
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

          {isVnc && (
            <div
              data-testid="vnc-input-status-panel"
              data-phase={derived.phase}
              data-control-granted={String(derived.controlGranted)}
              data-view-only={String(derived.viewOnly)}
              style={{
                display: "flex",
                flexDirection: "column",
                gap: 4,
                padding: "8px 12px",
                borderRadius: 8,
                border: "1px solid var(--border)",
                background: "var(--bg-elevated)",
              }}
            >
              <div className="row-between" style={{ gap: 8, flexWrap: "wrap" }}>
                <span className="small" data-testid="vnc-input-status-detail">
                  {derived.statusDetail}
                </span>
                {(derived.sessionId || derived.leaseId) && (
                  <span className="small muted mono">
                    {derived.sessionId ? `Session: ${derived.sessionId}` : ""}
                    {derived.sessionId && derived.leaseId ? " · " : ""}
                    {derived.leaseId ? `Lease: ${derived.leaseId}` : ""}
                  </span>
                )}
              </div>
              {derived.offerInputControl &&
                derived.action &&
                !derived.action.enabled &&
                derived.action.disabledReason && (
                  <div
                    id="vnc-input-disabled-reason"
                    data-testid="vnc-input-disabled-reason"
                    className="small muted"
                  >
                    Action unavailable: {derived.action.disabledReason}
                  </div>
                )}
            </div>
          )}

          {request.instructions && request.instructions.length > 0 && (
            <ul className="small muted" style={{ margin: 0, paddingLeft: 18 }}>
              {request.instructions.map((line, i) => (
                <li key={i}>{line}</li>
              ))}
            </ul>
          )}

          {request.mode === "vnc" && vncUrl && derived.viewerActive && (
            <div style={{ border: "1px solid var(--border)", borderRadius: 10, overflow: "hidden", height: 420 }}>
              <iframe
                title="Foundation Loopback noVNC Viewer"
                src={vncUrl}
                sandbox="allow-scripts allow-same-origin"
                style={{ width: "100%", height: "100%", border: "none", background: "#000" }}
              />
            </div>
          )}

          {request.mode === "vnc" && vncUrl && !derived.viewerActive && (
            <div
              data-testid="vnc-viewer-inactive"
              className="row small muted"
              style={{
                padding: "12px 14px",
                borderRadius: 10,
                border: "1px solid var(--border)",
                background: "var(--bg-elevated)",
              }}
            >
              <AlertTriangle size={14} />
              <span>
                Screen viewer is inactive ({derived.badgeText}). Input control is cleared.
              </span>
            </div>
          )}

          <div
            ref={termContainerRef}
            style={{
              height: request.mode === "vnc" && vncUrl && derived.viewerActive ? 180 : 380,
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
