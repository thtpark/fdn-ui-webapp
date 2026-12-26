import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, RefreshCw, RotateCcw, ShieldAlert, Wrench } from "lucide-react";
import type { JSONObject, Mutation, MutationKind, ProposalRecord } from "@shared/types";
import { asArray, asNumber, asObject, asString, isOutcomeUnknown } from "@shared/types";
import {
  AGENT_OPERATION_KIND_MAP,
  agentOperationKindLabel,
  collectTargetOperations,
  createClientOperationId,
  findAcceptedProposalById,
  findProposalByIdForMutation,
  findUncertainAgentOperationProposal,
  isAgentOperationFailure,
  isAgentOperationSuccess,
  isAgentOperationTerminal,
  mergeAgentOperation,
  parseAgentOperation,
  sameMutation,
  type TrackedAgentOperation,
} from "@shared/agentOperations";
import { useApp } from "../state/AppContext";
import { EntityTimestamp, ErrorNotice, JSONInspector, ResourceContent, StateBadge } from "../components/Common";

interface TargetControlError {
  message: string;
  operationId?: string;
  uncertain?: {
    operationId: string;
    mutation: Mutation;
    label: string;
  };
}

interface PendingControl {
  targetId: string;
  kind: MutationKind;
  title: string;
  description: string;
  submitted?: {
    operationId: string;
    mutation: Mutation;
  };
}

export const AgentDiagnosticsView: React.FC = () => {
  const {
    agents,
    diagnosticsAgentId,
    setDiagnosticsAgentId,
    getResource,
    loadResource,
    executeMutation,
    proposals,
    refreshProposals,
    setNotice,
    writing,
    isFounder,
    snapshot,
  } = useApp();

  const [pendingControl, setPendingControl] = useState<PendingControl | null>(null);
  const [controlReason, setControlReason] = useState("");
  const [controlConfirmed, setControlConfirmed] = useState(false);
  const [dispatching, setDispatching] = useState(false);
  const [sessionOperations, setSessionOperations] = useState<Record<string, TrackedAgentOperation>>({});
  const [errorByTarget, setErrorByTarget] = useState<Record<string, TargetControlError>>({});

  const dispatchingRef = useRef(false);
  const activeTargetRef = useRef(diagnosticsAgentId);
  activeTargetRef.current = diagnosticsAgentId;
  const pendingControlRef = useRef<PendingControl | null>(pendingControl);
  pendingControlRef.current = pendingControl;
  const proposalsRef = useRef<ProposalRecord[]>(proposals);
  proposalsRef.current = proposals;
  const refreshedForTerminalOpRef = useRef<Set<string>>(new Set());
  const lookedUpProposalOpsRef = useRef<Set<string>>(new Set());

  const closePendingControl = useCallback(() => {
    pendingControlRef.current = null;
    setPendingControl(null);
    setControlReason("");
    setControlConfirmed(false);
  }, []);

  const closePendingControlIfMatches = useCallback(
    (targetId: string, kind: MutationKind, operationId?: string) => {
      const current = pendingControlRef.current;
      if (!current || current.targetId !== targetId || current.kind !== kind) return;
      if (
        current.submitted &&
        operationId &&
        current.submitted.operationId !== operationId
      ) {
        return;
      }
      closePendingControl();
    },
    [closePendingControl],
  );

  useEffect(() => {
    if (!diagnosticsAgentId && agents.length > 0) {
      setDiagnosticsAgentId(asString(agents[0].id) ?? "");
    }
  }, [diagnosticsAgentId, agents, setDiagnosticsAgentId]);

  const query = useMemo(
    () => ({ kind: "diagnostics" as const, id: diagnosticsAgentId }),
    [diagnosticsAgentId],
  );
  const state = getResource(query);

  const trackedOperations = useMemo(
    () =>
      collectTargetOperations({
        targetId: diagnosticsAgentId,
        proposals,
        sessionOperations,
        getLookupValue: (id) => getResource({ kind: "operation", id }).value,
      }),
    [diagnosticsAgentId, proposals, sessionOperations, getResource],
  );

  const checkOperationStatus = useCallback(
    async (opId: string, fallbackTargetId?: string) => {
      if (!opId || !snapshot.connected) return;
      lookedUpProposalOpsRef.current.add(opId);
      const res = await loadResource({ kind: "operation", id: opId });
      const parsed = parseAgentOperation(res.value, fallbackTargetId, undefined, "lookup");
      if (!parsed || parsed.id !== opId) return;

      setSessionOperations((prev) => {
        const existing = prev[parsed.id];
        return {
          ...prev,
          [parsed.id]: existing ? mergeAgentOperation(existing, parsed) : parsed,
        };
      });

      if (
        isAgentOperationSuccess(parsed.state) &&
        !refreshedForTerminalOpRef.current.has(parsed.id) &&
        parsed.targetId &&
        activeTargetRef.current === parsed.targetId
      ) {
        refreshedForTerminalOpRef.current.add(parsed.id);
        void loadResource({ kind: "diagnostics", id: parsed.targetId });
      }
    },
    [loadResource, snapshot.connected],
  );

  // Close any open control form when switching target agents
  useEffect(() => {
    closePendingControl();
  }, [diagnosticsAgentId, closePendingControl]);

  // Load diagnostics and refresh any known non-terminal operations when target or connection changes
  useEffect(() => {
    if (!diagnosticsAgentId || !snapshot.connected) return;
    void loadResource({ kind: "diagnostics", id: diagnosticsAgentId });
    const nonTerminal = collectTargetOperations({
      targetId: diagnosticsAgentId,
      proposals,
      sessionOperations,
      getLookupValue: (id) => getResource({ kind: "operation", id }).value,
    }).filter((op) => !isAgentOperationTerminal(op.state));
    for (const op of nonTerminal) {
      void checkOperationStatus(op.id, diagnosticsAgentId);
    }
  }, [diagnosticsAgentId, snapshot.connected]);

  // Look up newly hydrated retained proposals once per non-terminal operation ID
  useEffect(() => {
    if (!diagnosticsAgentId || !snapshot.connected) return;
    for (const op of trackedOperations) {
      if (!isAgentOperationTerminal(op.state) && !lookedUpProposalOpsRef.current.has(op.id)) {
        void checkOperationStatus(op.id, diagnosticsAgentId);
      }
    }
  }, [diagnosticsAgentId, snapshot.connected, trackedOperations, checkOperationStatus]);

  // Reconcile submitted control forms and uncertain errors whenever retained proposals update
  useEffect(() => {
    const reconciledOperationIds = new Set<string>();
    const pending = pendingControl;

    if (pending?.submitted) {
      const matched = findProposalByIdForMutation(
        proposals,
        pending.submitted.operationId,
        pending.submitted.mutation,
      );
      if (matched?.state === "accepted") {
        reconciledOperationIds.add(matched.id);
        closePendingControl();
      } else if (matched?.state === "rejected") {
        const rejectionMsg = matched.failure?.message ?? `${pending.title} failed.`;
        setPendingControl((prev) => {
          if (
            prev &&
            prev.targetId === pending.targetId &&
            prev.submitted?.operationId === pending.submitted?.operationId
          ) {
            const unbound = { ...prev, submitted: undefined };
            pendingControlRef.current = unbound;
            return unbound;
          }
          return prev;
        });
        setErrorByTarget((prev) => ({
          ...prev,
          [pending.targetId]: {
            message: rejectionMsg,
            operationId: matched.id,
          },
        }));
      }
    }

    setErrorByTarget((prev) => {
      let changed = false;
      const next: Record<string, TargetControlError> = {};
      for (const [tid, err] of Object.entries(prev)) {
        const reconciledPending =
          err.operationId !== undefined && reconciledOperationIds.has(err.operationId);
        const reconciledUncertain =
          err.uncertain !== undefined &&
          Boolean(
            findAcceptedProposalById(
              proposals,
              err.uncertain.operationId,
              err.uncertain.mutation,
            ),
          );
        if (reconciledPending || reconciledUncertain) {
          changed = true;
          continue;
        }
        next[tid] = err;
      }
      return changed ? next : prev;
    });
  }, [proposals, pendingControl, closePendingControl]);

  // Refresh diagnostics once when a live observer snapshot moves an active target's operation to terminal success
  useEffect(() => {
    if (!diagnosticsAgentId || !snapshot.connected) return;
    for (const op of trackedOperations) {
      if (
        op.targetId === diagnosticsAgentId &&
        isAgentOperationSuccess(op.state) &&
        !refreshedForTerminalOpRef.current.has(op.id)
      ) {
        refreshedForTerminalOpRef.current.add(op.id);
        void loadResource({ kind: "diagnostics", id: diagnosticsAgentId });
        break;
      }
    }
  }, [diagnosticsAgentId, snapshot.connected, trackedOperations, loadResource]);

  const dispatchOperation = useCallback(
    async (
      mutation: Mutation,
      opts: {
        label: string;
        explicitOperationId?: string;
        closePendingOnSuccess?: boolean;
        boundToPendingControl?: boolean;
      },
    ) => {
      const targetId = mutation.target ?? diagnosticsAgentId;
      if (!targetId || !snapshot.connected || dispatchingRef.current || writing) return;

      const targetMutation: Mutation = { ...mutation, target: targetId };
      const priorError = errorByTarget[targetId];

      const reusableUncertainId =
        opts.explicitOperationId ??
        (priorError?.uncertain && sameMutation(priorError.uncertain.mutation, targetMutation)
          ? priorError.uncertain.operationId
          : undefined) ??
        findUncertainAgentOperationProposal(
          proposalsRef.current,
          targetId,
          targetMutation.kind,
          targetMutation.body,
        )?.id;

      const clientOperationId = reusableUncertainId || createClientOperationId();

      // Reconcile directly if retained proposals already prove this exact operation was accepted
      const alreadyAccepted = findAcceptedProposalById(
        proposalsRef.current,
        clientOperationId,
        targetMutation,
      );
      if (alreadyAccepted) {
        setNotice(null);
        setErrorByTarget((prev) => {
          if (!prev[targetId]) return prev;
          const next = { ...prev };
          delete next[targetId];
          return next;
        });
        if (opts.closePendingOnSuccess) {
          closePendingControlIfMatches(targetId, targetMutation.kind, clientOperationId);
        }
        const parsed = parseAgentOperation(
          alreadyAccepted.result,
          targetId,
          AGENT_OPERATION_KIND_MAP[targetMutation.kind],
          "proposal",
        );
        if (parsed) {
          lookedUpProposalOpsRef.current.add(parsed.id);
          setSessionOperations((prev) => {
            const existing = prev[parsed.id];
            return {
              ...prev,
              [parsed.id]: existing ? mergeAgentOperation(existing, parsed) : parsed,
            };
          });
          void checkOperationStatus(parsed.id, parsed.targetId || targetId);
        }
        return;
      }

      dispatchingRef.current = true;
      setDispatching(true);

      setNotice(null);
      setErrorByTarget((prev) => {
        if (!prev[targetId]) return prev;
        const next = { ...prev };
        delete next[targetId];
        return next;
      });

      const targetDiagQuery = { kind: "diagnostics" as const, id: targetId };

      try {
        const res = await executeMutation(targetMutation, {
          operationId: clientOperationId,
          refreshQueries: [targetDiagQuery],
          suppressGlobalNotice: true,
        });

        if (!res.ok) {
          const uncertain =
            res.proposalState === "uncertain" ||
            res.proposalState === "sending" ||
            (res.proposalState === undefined &&
              (res.errorCode
                ? isOutcomeUnknown({
                    code: res.errorCode,
                    message: res.error ?? "",
                    retryable: false,
                  })
                : true));

          const failedOperationId = res.operationId ?? clientOperationId;

          if (opts.boundToPendingControl) {
            setPendingControl((prev) => {
              if (
                prev &&
                prev.targetId === targetId &&
                prev.submitted?.operationId === clientOperationId
              ) {
                const updated: PendingControl = uncertain
                  ? {
                      ...prev,
                      submitted: {
                        operationId: failedOperationId,
                        mutation: targetMutation,
                      },
                    }
                  : { ...prev, submitted: undefined };
                pendingControlRef.current = updated;
                return updated;
              }
              return prev;
            });
          }

          setErrorByTarget((prev) => ({
            ...prev,
            [targetId]: {
              message: res.error ?? `${opts.label} failed.`,
              operationId: failedOperationId,
              uncertain: uncertain
                ? {
                    operationId: failedOperationId,
                    mutation: targetMutation,
                    label: opts.label,
                  }
                : undefined,
            },
          }));
          return;
        }

        setNotice(null);
        setErrorByTarget((prev) => {
          if (!prev[targetId]) return prev;
          const next = { ...prev };
          delete next[targetId];
          return next;
        });

        if (opts.closePendingOnSuccess) {
          closePendingControlIfMatches(
            targetId,
            targetMutation.kind,
            res.operationId ?? clientOperationId,
          );
        }

        const returnedOp = parseAgentOperation(
          res.result,
          targetId,
          AGENT_OPERATION_KIND_MAP[targetMutation.kind],
          "dispatch",
        );

        if (!returnedOp) {
          setErrorByTarget((prev) => ({
            ...prev,
            [targetId]: {
              message: `${opts.label} succeeded, but no operation ID was returned for status lookup.`,
              operationId: res.operationId ?? clientOperationId,
            },
          }));
          return;
        }

        lookedUpProposalOpsRef.current.add(returnedOp.id);
        setSessionOperations((prev) => {
          const existing = prev[returnedOp.id];
          return {
            ...prev,
            [returnedOp.id]: existing ? mergeAgentOperation(existing, returnedOp) : returnedOp,
          };
        });

        void checkOperationStatus(returnedOp.id, returnedOp.targetId || targetId);
      } finally {
        dispatchingRef.current = false;
        setDispatching(false);
      }
    },
    [
      diagnosticsAgentId,
      snapshot.connected,
      writing,
      errorByTarget,
      setNotice,
      executeMutation,
      checkOperationStatus,
      closePendingControlIfMatches,
    ],
  );

  const openControl = (kind: MutationKind, title: string, description: string) => {
    if (!diagnosticsAgentId) return;
    const next: PendingControl = { targetId: diagnosticsAgentId, kind, title, description };
    pendingControlRef.current = next;
    setPendingControl(next);
    setControlReason("");
    setControlConfirmed(false);
  };

  const submitControl = async () => {
    const current = pendingControlRef.current;
    if (
      !current ||
      current.targetId !== diagnosticsAgentId ||
      !diagnosticsAgentId ||
      !snapshot.connected ||
      dispatchingRef.current ||
      writing ||
      (!current.submitted && (!controlReason.trim() || !controlConfirmed))
    ) {
      return;
    }

    const targetMutation: Mutation = current.submitted
      ? current.submitted.mutation
      : {
          kind: current.kind,
          target: current.targetId,
          body: { reason: controlReason.trim() },
        };

    const priorError = errorByTarget[current.targetId];
    const boundOperationId =
      current.submitted?.operationId ??
      (priorError?.uncertain && sameMutation(priorError.uncertain.mutation, targetMutation)
        ? priorError.uncertain.operationId
        : undefined) ??
      findUncertainAgentOperationProposal(
        proposalsRef.current,
        current.targetId,
        targetMutation.kind,
        targetMutation.body,
      )?.id ??
      createClientOperationId();

    if (!current.submitted) {
      const boundControl: PendingControl = {
        ...current,
        submitted: {
          operationId: boundOperationId,
          mutation: targetMutation,
        },
      };
      pendingControlRef.current = boundControl;
      setPendingControl(boundControl);
    }

    await dispatchOperation(targetMutation, {
      label: current.title,
      explicitOperationId: boundOperationId,
      closePendingOnSuccess: true,
      boundToPendingControl: true,
    });
  };

  const handleReload = () => {
    if (!diagnosticsAgentId || !snapshot.connected) return;
    void loadResource(query);
    void refreshProposals();
    for (const op of trackedOperations) {
      if (!isAgentOperationTerminal(op.state)) {
        void checkOperationStatus(op.id, diagnosticsAgentId);
      }
    }
  };

  const activeError = diagnosticsAgentId ? errorByTarget[diagnosticsAgentId] : undefined;
  const activePendingControl =
    pendingControl && pendingControl.targetId === diagnosticsAgentId ? pendingControl : null;
  const controlsBusy = dispatching || writing;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div className="card">
        <div className="row-between wrap">
          <div className="row">
            <strong>Per-agent diagnostics</strong>
            <select
              className="select"
              style={{ width: 220 }}
              aria-label="Diagnostics target agent"
              value={diagnosticsAgentId}
              onChange={(e) => setDiagnosticsAgentId(e.target.value)}
            >
              {agents.map((a) => (
                <option key={asString(a.id)} value={asString(a.id)}>
                  {asString(a.name)} ({asString(a.mode)})
                </option>
              ))}
            </select>
          </div>
          <div className="row wrap">
            <button
              type="button"
              className="btn btn-sm"
              disabled={!diagnosticsAgentId || !snapshot.connected}
              onClick={handleReload}
            >
              <RefreshCw size={13} /> Reload
            </button>
            {isFounder && snapshot.connected && (
              <>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={!diagnosticsAgentId || controlsBusy}
                  onClick={() =>
                    void dispatchOperation(
                      { kind: "diagnosticRefresh", target: diagnosticsAgentId },
                      { label: "Request fresh inspection" },
                    )
                  }
                >
                  Request fresh inspection
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={!diagnosticsAgentId || controlsBusy}
                  onClick={() =>
                    openControl(
                      "sessionRepair",
                      "Recover closed session fence",
                      "Recovers an exact proven closed-session fence without force-clearing active work.",
                    )
                  }
                >
                  <Wrench size={13} /> Recover fence
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  disabled={!diagnosticsAgentId || controlsBusy}
                  onClick={() =>
                    openControl(
                      "runtimeReset",
                      "Reset agent runtime",
                      "Resets the responsive runtime while preserving identity, sign-in, mode, history, journals and budgets.",
                    )
                  }
                >
                  <RotateCcw size={13} /> Reset runtime
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  disabled={!diagnosticsAgentId || controlsBusy}
                  onClick={() =>
                    openControl(
                      "nativeRestart",
                      "Request independent native service restart",
                      "Requests restart via the independent Foundation root maintenance receiver. Preserves state and never force-clears work.",
                    )
                  }
                >
                  <ShieldAlert size={13} /> Native restart
                </button>
              </>
            )}
          </div>
        </div>
        {activeError && (
          <div
            data-testid="diagnostics-control-error"
            style={{ marginTop: 12, display: "flex", flexDirection: "column", gap: 8 }}
          >
            <ErrorNotice message={activeError.message} />
            {activeError.uncertain && (
              <div className="row">
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={controlsBusy || !snapshot.connected}
                  onClick={() => {
                    const retry = activeError.uncertain;
                    if (!retry) return;
                    const matchesPending =
                      pendingControlRef.current?.targetId === diagnosticsAgentId &&
                      pendingControlRef.current?.submitted?.operationId === retry.operationId;
                    void dispatchOperation(retry.mutation, {
                      label: retry.label,
                      explicitOperationId: retry.operationId,
                      closePendingOnSuccess: true,
                      boundToPendingControl: matchesPending,
                    });
                  }}
                >
                  <RefreshCw size={12} /> Retry exact operation
                </button>
                <span className="small muted mono">{activeError.uncertain.operationId}</span>
              </div>
            )}
          </div>
        )}
      </div>

      {activePendingControl && (
        <div className="card" style={{ borderColor: "var(--orange)" }}>
          <div className="row" style={{ fontWeight: 700, color: "var(--orange)", marginBottom: 6 }}>
            <AlertTriangle size={16} /> Confirm Founder Control · {activePendingControl.title}
          </div>
          <p className="small muted" style={{ margin: "0 0 10px" }}>
            {activePendingControl.description}
          </p>
          <div className="field-group" style={{ marginBottom: 10 }}>
            <label className="field-label">Reviewed non-secret reason (required)</label>
            <input
              className="input"
              value={controlReason}
              disabled={controlsBusy || Boolean(activePendingControl.submitted)}
              onChange={(e) => setControlReason(e.target.value)}
              placeholder="Explain why this recovery/reset/restart is requested..."
            />
          </div>
          <label className="row small" style={{ marginBottom: 10 }}>
            <input
              type="checkbox"
              checked={controlConfirmed}
              disabled={controlsBusy || Boolean(activePendingControl.submitted)}
              onChange={(e) => setControlConfirmed(e.target.checked)}
            />
            I understand queued/checking is not completion and want to dispatch this exact operation.
          </label>
          {activePendingControl.submitted && (
            <p className="small muted mono" data-testid="pending-control-bound-id" style={{ margin: "0 0 10px" }}>
              Bound to operation ID {activePendingControl.submitted.operationId} until resolved. Retrying replays this exact operation ID.
            </p>
          )}
          <div className="row">
            <button
              type="button"
              className="btn btn-danger btn-sm"
              disabled={
                controlsBusy ||
                (!activePendingControl.submitted && (!controlReason.trim() || !controlConfirmed))
              }
              onClick={() => void submitControl()}
            >
              Confirm &amp; dispatch
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={controlsBusy}
              onClick={closePendingControl}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {diagnosticsAgentId && trackedOperations.length > 0 && (
        <div className="card" data-testid="tracked-agent-operations">
          <div className="card-title">
            <span>Tracked Founder Operations ({trackedOperations.length})</span>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {trackedOperations.map((op) => {
              const lookupState = getResource({ kind: "operation", id: op.id });
              const terminal = isAgentOperationTerminal(op.state);
              const succeeded = isAgentOperationSuccess(op.state);
              const failed = isAgentOperationFailure(op.state);
              const outcomeDetails = [
                op.resultCode,
                op.modeAtCheck ? `mode: ${op.modeAtCheck}` : undefined,
                op.workSlot ? `slot: ${op.workSlot}` : undefined,
                op.providerSummary ? `provider: ${op.providerSummary}` : undefined,
                op.automationMayResume === true ? "automation may resume" : undefined,
              ].filter((part): part is string => Boolean(part));

              return (
                <div
                  key={op.id}
                  data-testid={`agent-operation-${op.id}`}
                  style={{
                    border: "1px solid var(--border)",
                    borderRadius: 8,
                    padding: "10px 12px",
                    display: "flex",
                    flexDirection: "column",
                    gap: 6,
                  }}
                >
                  <div className="row-between wrap">
                    <div className="row wrap">
                      <strong className="mono small">{op.id}</strong>
                      <span className="small muted">{agentOperationKindLabel(op.kind)}</span>
                      <StateBadge text={op.state} />
                    </div>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={lookupState.loading || !snapshot.connected}
                      onClick={() => void checkOperationStatus(op.id, diagnosticsAgentId)}
                    >
                      <RefreshCw size={12} /> {lookupState.loading ? "Checking..." : "Check status"}
                    </button>
                  </div>

                  {op.reason && <div className="small muted">{op.reason}</div>}

                  {!terminal && (
                    <div className="small muted">
                      {op.state.toLowerCase() === "checking"
                        ? "Checking — target agent is running this operation."
                        : "Queued — waiting for target agent (not complete)."}
                    </div>
                  )}

                  {succeeded && (
                    <div className="small" style={{ color: "var(--accent)", fontWeight: 500 }}>
                      Completed ({op.state})
                      {outcomeDetails.length > 0 ? ` · ${outcomeDetails.join(" · ")}` : ""}
                    </div>
                  )}

                  {failed && (
                    <div
                      className="small"
                      data-testid={`agent-operation-failure-${op.id}`}
                      style={{ color: "var(--red)", fontWeight: 500 }}
                    >
                      Operation failed ({op.state})
                      {outcomeDetails.length > 0 ? ` · ${outcomeDetails.join(" · ")}` : ""}
                    </div>
                  )}

                  {lookupState.failure && (
                    <ErrorNotice message={`Status lookup failed for ${op.id}: ${lookupState.failure}`} />
                  )}

                  <div className="row wrap small muted">
                    {op.createdAt && <EntityTimestamp seconds={op.createdAt} label="Created" />}
                    {!terminal && op.expiresAt && (
                      <>
                        <span>·</span>
                        <EntityTimestamp seconds={op.expiresAt} label="Expires" />
                      </>
                    )}
                    {op.startedAt && (
                      <>
                        <span>·</span>
                        <EntityTimestamp seconds={op.startedAt} label="Started" />
                      </>
                    )}
                    {op.finishedAt && (
                      <>
                        <span>·</span>
                        <EntityTimestamp seconds={op.finishedAt} label="Finished" />
                      </>
                    )}
                  </div>

                  <JSONInspector value={op.raw} title="Operation details" />
                </div>
              );
            })}
          </div>
        </div>
      )}

      {diagnosticsAgentId && (
        <div className="card">
          <ResourceContent state={state}>
            {(value) => {
              const obj = asObject(value);
              const health = asObject(obj?.health);
              const activeProblems =
                (asArray(obj?.active_problems) as JSONObject[]) ??
                ((asArray(health?.problems) as JSONObject[]) ?? []).filter((p) => !asNumber(p.resolved_at));
              const displayName = asString(obj?.agent_name) ?? asString(obj?.name) ?? diagnosticsAgentId;
              const freshness =
                asString(obj?.freshness) ??
                (obj?.stale === true ? "stale" : obj?.stale === false ? "fresh" : "unknown");
              const authMode = asString(obj?.authoritative_mode) ?? asString(obj?.mode) ?? "manual";
              const reasonText =
                asString(obj?.reason) ??
                (health
                  ? `Provider: ${asString(health.provider) ?? "—"} (${asString(health.authentication) ?? "unknown"}) · Phase: ${asString(health.phase) ?? "—"} · Activity: ${asString(health.activity) ?? "—"}`
                  : "");
              return (
                <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                  <div className="row wrap">
                    <strong>{displayName}</strong>
                    <StateBadge text={asString(obj?.state) ?? "unknown"} />
                    <StateBadge text={freshness} />
                    <StateBadge text={authMode} />
                  </div>
                  {reasonText && <p className="small" style={{ margin: 0 }}>{reasonText}</p>}
                  <div className="row wrap small muted">
                    <EntityTimestamp seconds={asNumber(obj?.server_time) ?? asNumber(obj?.observed_at)} label="Server clock" />
                    <span>·</span>
                    <EntityTimestamp seconds={asNumber(obj?.target_clock_time) ?? asNumber(health?.observed_at)} label="Target clock" />
                    <span>·</span>
                    <EntityTimestamp seconds={asNumber(obj?.last_heartbeat_at) ?? asNumber(obj?.last_seen)} label="Last heartbeat" />
                    <span>· Pending replies: <strong>{asNumber(obj?.pending_replies) ?? 0}</strong></span>
                  </div>
                  {activeProblems.length > 0 && (
                    <ErrorNotice
                      message={`Active component problems: ${activeProblems.map((p) => asString(p.message) ?? "").join("; ")}`}
                    />
                  )}
                  <JSONInspector value={value} title="Full diagnostics payload" />
                </div>
              );
            }}
          </ResourceContent>
        </div>
      )}
    </div>
  );
};
