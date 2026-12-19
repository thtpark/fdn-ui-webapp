import React, { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, RefreshCw, RotateCcw, Search, ShieldAlert, Wrench } from "lucide-react";
import type { JSONObject, Mutation, MutationKind } from "@shared/types";
import { asArray, asNumber, asObject, asString } from "@shared/types";
import {
  describeRepairDispatchFailure,
  describeRepairOperationOutcome,
  evaluateFenceRepairEvidence,
  evaluateFenceRepairReconciliation,
  isValidOperationId,
  type EligibleFenceRepairEvidence,
} from "@shared/fenceRepair";
import { useApp } from "../state/AppContext";
import {
  EntityTimestamp,
  ErrorNotice,
  JSONInspector,
  ResourceContent,
  StateBadge,
} from "../components/Common";

interface PendingControlState {
  kind: MutationKind;
  targetId: string;
  title: string;
  description: string;
  boundEvidence?: EligibleFenceRepairEvidence;
}

interface TargetControlError {
  kind: MutationKind;
  message: string;
  outcome: "rejected" | "uncertain" | "validation";
  operationId?: string;
}

interface UncertainRepairState {
  operationId?: string;
  inspectionId?: string;
  mutation: Mutation;
  message: string;
}

function formatRemaining(seconds: number | undefined): string {
  if (seconds === undefined) return "—";
  if (seconds <= 0) return "Expired";
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return mins > 0 ? `${mins}m ${secs}s remaining` : `${secs}s remaining`;
}

export const AgentDiagnosticsView: React.FC = () => {
  const {
    agents,
    diagnosticsAgentId,
    setDiagnosticsAgentId,
    getResource,
    loadResource,
    executeMutation,
    observeOperationId,
    proposals,
    refreshProposals,
    isFounder,
    snapshot,
    writing,
    setNotice,
  } = useApp();

  const [pendingControl, setPendingControl] = useState<PendingControlState | null>(null);
  const [controlReason, setControlReason] = useState("");
  const [controlConfirmed, setControlConfirmed] = useState(false);

  const [diagnosticOpIdByTarget, setDiagnosticOpIdByTarget] = useState<Record<string, string>>({});
  const [repairOpIdByTarget, setRepairOpIdByTarget] = useState<Record<string, string>>({});
  const [repairInspectionLink, setRepairInspectionLink] = useState<Record<string, string>>({});
  const [controlErrorByTarget, setControlErrorByTarget] = useState<
    Record<string, TargetControlError | null>
  >({});
  const [uncertainRepairByTarget, setUncertainRepairByTarget] = useState<
    Record<string, UncertainRepairState | null>
  >({});
  const [reconcileNoticeByTarget, setReconcileNoticeByTarget] = useState<
    Record<string, string | null>
  >({});
  const [lookupInputByTarget, setLookupInputByTarget] = useState<Record<string, string>>({});
  const [refreshBusyByTarget, setRefreshBusyByTarget] = useState<Record<string, boolean>>({});
  const [clockMs, setClockMs] = useState<number>(() => Date.now());

  const activeTargetRef = useRef(diagnosticsAgentId);
  activeTargetRef.current = diagnosticsAgentId;

  useEffect(() => {
    if (!diagnosticsAgentId && agents.length > 0) {
      setDiagnosticsAgentId(asString(agents[0].id) ?? "");
    }
  }, [diagnosticsAgentId, agents, setDiagnosticsAgentId]);

  // Isolate confirmation state and stale global error banners across target switches.
  useEffect(() => {
    setPendingControl(null);
    setControlReason("");
    setControlConfirmed(false);
    setNotice(null);
  }, [diagnosticsAgentId, setNotice]);

  const query = useMemo(
    () => ({ kind: "diagnostics" as const, id: diagnosticsAgentId }),
    [diagnosticsAgentId],
  );
  const state = getResource(query);

  useEffect(() => {
    if (diagnosticsAgentId && snapshot.connected) {
      void loadResource(query);
    }
  }, [diagnosticsAgentId, snapshot.connected, loadResource, query]);

  // Discover latest accepted diagnosticRefresh / sessionRepair operations from local proposals
  // (never trusting cached proposal payloads as fresh — always loading live from the server).
  const latestDiagnosticFromProposals = useMemo(() => {
    if (!diagnosticsAgentId) return undefined;
    let best: { id: string; ts: number } | undefined;
    for (const p of proposals) {
      if (
        p.state !== "accepted" ||
        p.mutation.kind !== "diagnosticRefresh" ||
        p.mutation.target !== diagnosticsAgentId
      ) {
        continue;
      }
      const opObj = asObject(p.result);
      const id = asString(opObj?.id);
      if (!isValidOperationId(id)) continue;
      const ts = asNumber(opObj?.created_at) ?? p.updatedAt;
      if (!best || ts > best.ts) {
        best = { id, ts };
      }
    }
    return best?.id;
  }, [proposals, diagnosticsAgentId]);

  const latestRepairFromProposals = useMemo(() => {
    if (!diagnosticsAgentId) return undefined;
    let best: { id: string; inspectionID?: string; ts: number } | undefined;
    for (const p of proposals) {
      if (
        p.state !== "accepted" ||
        p.mutation.kind !== "sessionRepair" ||
        p.mutation.target !== diagnosticsAgentId
      ) {
        continue;
      }
      const opObj = asObject(p.result);
      const id = asString(opObj?.id);
      if (!isValidOperationId(id)) continue;
      const ts = asNumber(opObj?.created_at) ?? p.updatedAt;
      if (!best || ts > best.ts) {
        best = { id, inspectionID: p.mutation.inspectionID, ts };
      }
    }
    return best;
  }, [proposals, diagnosticsAgentId]);

  const uncertainRepairFromProposals = useMemo(() => {
    if (!diagnosticsAgentId) return undefined;
    let latest: (typeof proposals)[number] | undefined;
    for (const p of proposals) {
      if (
        (p.state !== "uncertain" && p.state !== "sending") ||
        p.mutation.kind !== "sessionRepair" ||
        p.mutation.target !== diagnosticsAgentId
      ) {
        continue;
      }
      if (!latest || p.updatedAt >= latest.updatedAt) {
        latest = p;
      }
    }
    if (!latest) return undefined;
    const failure = describeRepairDispatchFailure({
      error: latest.failure?.message,
      errorCode: latest.failure?.code,
      uncertain: true,
      proposalState: latest.state,
      operationId: latest.id,
    });
    return {
      operationId: latest.id,
      inspectionId: latest.mutation.inspectionID,
      mutation: latest.mutation,
      message: failure.message,
    } satisfies UncertainRepairState;
  }, [proposals, diagnosticsAgentId]);

  const activeDiagnosticOpId = diagnosticsAgentId
    ? diagnosticOpIdByTarget[diagnosticsAgentId] ??
      latestDiagnosticFromProposals ??
      uncertainRepairFromProposals?.inspectionId
    : undefined;
  const activeRepairOpId = diagnosticsAgentId
    ? repairOpIdByTarget[diagnosticsAgentId] ?? latestRepairFromProposals?.id
    : undefined;

  const diagOpQuery = useMemo(
    () => (activeDiagnosticOpId ? { kind: "operation" as const, id: activeDiagnosticOpId } : null),
    [activeDiagnosticOpId],
  );
  const repairOpQuery = useMemo(
    () => (activeRepairOpId ? { kind: "operation" as const, id: activeRepairOpId } : null),
    [activeRepairOpId],
  );

  const diagOpState = diagOpQuery ? getResource(diagOpQuery) : undefined;
  const repairOpState = repairOpQuery ? getResource(repairOpQuery) : undefined;

  // Fetch & observe tracked operations whenever the selected target or tracked ID changes.
  useEffect(() => {
    if (!snapshot.connected || !activeDiagnosticOpId || !diagOpQuery) return;
    observeOperationId(activeDiagnosticOpId);
    void loadResource(diagOpQuery);
  }, [snapshot.connected, diagnosticsAgentId, activeDiagnosticOpId, diagOpQuery, observeOperationId, loadResource]);

  useEffect(() => {
    if (!snapshot.connected || !activeRepairOpId || !repairOpQuery) return;
    observeOperationId(activeRepairOpId);
    void loadResource(repairOpQuery);
  }, [snapshot.connected, diagnosticsAgentId, activeRepairOpId, repairOpQuery, observeOperationId, loadResource]);

  const repairOutcome = useMemo(
    () => describeRepairOperationOutcome(repairOpState?.value),
    [repairOpState?.value],
  );

  // Determine whether the active diagnostic operation was already consumed/invalidated
  // by a terminal repair attempt (recovered, rejected, or operator-required).
  const supersededOperationIds = useMemo(() => {
    if (!activeDiagnosticOpId || !repairOutcome || !repairOutcome.invalidatesDiagnostic) {
      return [] as string[];
    }
    const linkedInspection =
      repairInspectionLink[repairOutcome.operationId] ??
      (latestRepairFromProposals?.id === repairOutcome.operationId
        ? latestRepairFromProposals.inspectionID
        : undefined);
    if (linkedInspection) {
      return linkedInspection === activeDiagnosticOpId ? [activeDiagnosticOpId] : [];
    }
    const diagObj = asObject(diagOpState?.value);
    const diagCreatedAt = asNumber(diagObj?.created_at);
    const diagFence = asObject(asObject(asObject(diagObj?.result)?.observation)?.session_fence);
    if (
      repairOutcome.targetId === diagnosticsAgentId &&
      diagCreatedAt !== undefined &&
      repairOutcome.createdAt !== undefined &&
      repairOutcome.createdAt >= diagCreatedAt &&
      repairOutcome.sessionId !== undefined &&
      repairOutcome.sessionId === asString(diagFence?.session_id) &&
      repairOutcome.expectedFence !== undefined &&
      repairOutcome.expectedFence === asString(diagFence?.fingerprint)
    ) {
      return [activeDiagnosticOpId];
    }
    return [] as string[];
  }, [
    activeDiagnosticOpId,
    repairOutcome,
    repairInspectionLink,
    latestRepairFromProposals,
    diagOpState?.value,
    diagnosticsAgentId,
  ]);

  const evaluation = useMemo(
    () =>
      evaluateFenceRepairEvidence({
        targetAgentId: diagnosticsAgentId,
        actorId: snapshot.actor?.id,
        diagnosticOperation: diagOpState?.value,
        fetchedAtMs: diagOpState?.loadedAt,
        nowMs: clockMs,
        passiveDiagnostics: state.value,
        supersededOperationIds,
      }),
    [
      diagnosticsAgentId,
      snapshot.actor?.id,
      diagOpState?.value,
      diagOpState?.loadedAt,
      clockMs,
      state.value,
      supersededOperationIds,
    ],
  );

  // Local 1-second clock tick only while a refreshed diagnostic has an active server expiry window.
  const hasActiveExpiryWindow =
    evaluation.operationSummary?.state === "refreshed" &&
    evaluation.operationSummary?.serverObservedAt !== undefined &&
    evaluation.operationSummary.serverObservedAt > 0 &&
    evaluation.operationSummary?.expiresAt !== undefined &&
    (evaluation.operationSummary.remainingSeconds ?? 0) > 0;

  useEffect(() => {
    if (!hasActiveExpiryWindow) return;
    const timer = window.setInterval(() => {
      setClockMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [hasActiveExpiryWindow]);

  const localUncertainRepair = diagnosticsAgentId
    ? uncertainRepairByTarget[diagnosticsAgentId] ?? null
    : null;
  const localUncertainResolvedInProposals = Boolean(
    localUncertainRepair?.operationId &&
      proposals.some(
        (p) =>
          p.id === localUncertainRepair.operationId &&
          p.state !== "uncertain" &&
          p.state !== "sending",
      ),
  );
  const activeUncertainRepair = diagnosticsAgentId
    ? uncertainRepairFromProposals ??
      (localUncertainResolvedInProposals ? null : localUncertainRepair)
    : null;

  const reconcileCheck = useMemo(() => {
    if (!activeUncertainRepair) return null;
    return evaluateFenceRepairReconciliation({
      pendingMutation: activeUncertainRepair.mutation,
      evaluation,
    });
  }, [activeUncertainRepair, evaluation]);

  const activeReconcileNotice = diagnosticsAgentId
    ? reconcileNoticeByTarget[diagnosticsAgentId] ?? null
    : null;

  const reconcileGateReason = activeUncertainRepair?.operationId
    ? reconcileCheck && !reconcileCheck.ok
      ? `Reconciliation redispatch requires fresh matching diagnostics: ${reconcileCheck.reason} Original operation ${activeUncertainRepair.operationId} remains uncertain. Request a fresh inspection to verify current state.`
      : activeReconcileNotice
    : activeReconcileNotice;

  const repairInFlight =
    repairOutcome !== null &&
    repairOutcome.targetId === diagnosticsAgentId &&
    repairOutcome.isPending;

  const canOfferRepair =
    isFounder &&
    snapshot.connected &&
    evaluation.eligible &&
    !repairInFlight &&
    !activeUncertainRepair &&
    !writing;

  const repairBlockedReason = activeUncertainRepair
    ? `Previous fence repair dispatch${activeUncertainRepair.operationId ? ` (${activeUncertainRepair.operationId})` : ""} has an uncertain outcome; reconcile the preserved proposal with fresh matching diagnostics before starting another repair.`
    : repairInFlight
      ? `Repair operation ${repairOutcome?.operationId ?? ""} is currently ${repairOutcome?.state ?? "pending"}; wait for its outcome before starting another repair.`
      : evaluation.eligible
        ? undefined
        : evaluation.reason;

  const activeError = diagnosticsAgentId ? controlErrorByTarget[diagnosticsAgentId] ?? null : null;

  // Check if the open confirmation panel's bound diagnostic evidence is still fresh and matching.
  const pendingRepairMismatchReason = useMemo(() => {
    if (!pendingControl || pendingControl.kind !== "sessionRepair") return undefined;
    if (pendingControl.targetId !== diagnosticsAgentId) {
      return "Selected target changed; re-open fence repair for the current target.";
    }
    if (activeUncertainRepair) {
      return "A previous fence repair dispatch has an uncertain outcome; reconcile it before sending another repair.";
    }
    if (repairInFlight) {
      return "A fence repair operation is already in progress for this target.";
    }
    if (!evaluation.eligible) {
      return evaluation.reason;
    }
    const bound = pendingControl.boundEvidence;
    if (
      !bound ||
      evaluation.evidence.operationId !== bound.operationId ||
      evaluation.evidence.sessionId !== bound.sessionId ||
      evaluation.evidence.expectedFence !== bound.expectedFence
    ) {
      return "Fresh diagnostic evidence changed since this form opened; review the new inspection before dispatching.";
    }
    return undefined;
  }, [pendingControl, diagnosticsAgentId, activeUncertainRepair, repairInFlight, evaluation]);

  const handleRequestFreshInspection = async () => {
    const target = diagnosticsAgentId;
    if (!target || !isFounder || !snapshot.connected || refreshBusyByTarget[target]) return;
    setRefreshBusyByTarget((prev) => ({ ...prev, [target]: true }));
    setControlErrorByTarget((prev) => ({ ...prev, [target]: null }));
    setReconcileNoticeByTarget((prev) => ({ ...prev, [target]: null }));
    setNotice(null);
    try {
      const res = await executeMutation(
        { kind: "diagnosticRefresh", target },
        { refreshQueries: [{ kind: "diagnostics", id: target }] },
      );
      if (!res.ok) {
        setNotice(null);
        const rawErr = res.error ?? "Fresh diagnostic inspection request did not complete.";
        setControlErrorByTarget((prev) => ({
          ...prev,
          [target]: {
            kind: "diagnosticRefresh",
            message: res.uncertain
              ? `Fresh diagnostic inspection dispatch outcome is uncertain${res.operationId ? ` (operation ${res.operationId})` : ""}: ${rawErr} Reconcile the preserved proposal or reload diagnostics before retrying.`
              : rawErr,
            outcome: res.uncertain ? "uncertain" : "rejected",
            operationId: res.operationId,
          },
        }));
        return;
      }
      const opObj = asObject(res.result);
      const opId = asString(opObj?.id);
      if (isValidOperationId(opId)) {
        setDiagnosticOpIdByTarget((prev) => ({ ...prev, [target]: opId }));
        // If there was a proposal-less local uncertain marker (no server-stored uncertain proposal),
        // starting a brand new inspection allows reviewing the newly observed live state.
        setUncertainRepairByTarget((prev) => {
          const cur = prev[target];
          if (cur && !cur.operationId && cur.inspectionId !== opId) {
            return { ...prev, [target]: null };
          }
          return prev;
        });
        observeOperationId(opId);
        await loadResource({ kind: "operation", id: opId });
        setClockMs(Date.now());
      }
    } finally {
      setRefreshBusyByTarget((prev) => ({ ...prev, [target]: false }));
    }
  };

  const handleLookupInspection = async () => {
    const target = diagnosticsAgentId;
    if (!target || !snapshot.connected) return;
    const candidate = (lookupInputByTarget[target] ?? "").trim();
    if (!isValidOperationId(candidate)) {
      setControlErrorByTarget((prev) => ({
        ...prev,
        [target]: {
          kind: "diagnosticRefresh",
          message: "Enter a valid diagnostic operation ID (for example agent_operation_...).",
          outcome: "validation",
        },
      }));
      return;
    }
    setControlErrorByTarget((prev) => ({ ...prev, [target]: null }));
    setReconcileNoticeByTarget((prev) => ({ ...prev, [target]: null }));
    setNotice(null);
    setDiagnosticOpIdByTarget((prev) => ({ ...prev, [target]: candidate }));
    observeOperationId(candidate);
    const loaded = await loadResource({ kind: "operation", id: candidate });
    setClockMs(Date.now());
    if (loaded.failure) {
      setControlErrorByTarget((prev) => ({
        ...prev,
        [target]: {
          kind: "diagnosticRefresh",
          message: `Could not load diagnostic operation ${candidate}: ${loaded.failure}`,
          outcome: "validation",
        },
      }));
    }
  };

  const handleReconcileUncertainRepair = async () => {
    const target = diagnosticsAgentId;
    if (!target || !isFounder || !snapshot.connected || writing) return;
    const pending = activeUncertainRepair;
    if (!pending?.operationId) {
      await refreshProposals();
      return;
    }

    const nowMs = Date.now();
    setClockMs(nowMs);
    const liveEval = evaluateFenceRepairEvidence({
      targetAgentId: target,
      actorId: snapshot.actor?.id,
      diagnosticOperation: diagOpState?.value,
      fetchedAtMs: diagOpState?.loadedAt,
      nowMs,
      passiveDiagnostics: state.value,
      supersededOperationIds,
    });
    const liveReconcile = evaluateFenceRepairReconciliation({
      pendingMutation: pending.mutation,
      evaluation: liveEval,
    });
    if (!liveReconcile.ok) {
      setNotice(null);
      setReconcileNoticeByTarget((prev) => ({
        ...prev,
        [target]: `Reconciliation redispatch blocked: ${liveReconcile.reason} No new repair request was sent; original operation ${pending.operationId} remains uncertain.`,
      }));
      return;
    }

    setControlErrorByTarget((prev) => ({ ...prev, [target]: null }));
    setReconcileNoticeByTarget((prev) => ({ ...prev, [target]: null }));
    setNotice(null);
    const res = await executeMutation(liveReconcile.mutationToDispatch, {
      operationId: pending.operationId,
      refreshQueries: [{ kind: "diagnostics", id: target }],
    });
    if (!res.ok) {
      setNotice(null);
      // Only a confirmed Foundation rejection resolves the uncertain state; stale/missing
      // diagnostics or repeat transport/timeout errors preserve the original op ID and state.
      if (res.proposalState === "rejected") {
        const failure = describeRepairDispatchFailure({
          error: res.error,
          errorCode: res.errorCode,
          uncertain: false,
          proposalState: res.proposalState,
          operationId: res.operationId ?? pending.operationId,
        });
        setUncertainRepairByTarget((prev) => ({ ...prev, [target]: null }));
        setReconcileNoticeByTarget((prev) => ({ ...prev, [target]: null }));
        setControlErrorByTarget((prev) => ({
          ...prev,
          [target]: {
            kind: "sessionRepair",
            message: failure.message,
            outcome: "rejected",
            operationId: failure.operationId,
          },
        }));
        return;
      }

      if (diagOpQuery) {
        void loadResource(diagOpQuery);
      }
      const preservedOpId = res.operationId ?? pending.operationId;
      const isFreshnessGateBlock =
        res.errorCode === "prerequisite" ||
        res.errorCode === "invalid" ||
        res.errorCode === "conflict";
      if (isFreshnessGateBlock && res.error) {
        setReconcileNoticeByTarget((prev) => ({
          ...prev,
          [target]: res.error!,
        }));
      } else {
        const failure = describeRepairDispatchFailure({
          error: res.error,
          errorCode: res.errorCode,
          uncertain: true,
          proposalState: res.proposalState ?? "uncertain",
          operationId: preservedOpId,
        });
        setUncertainRepairByTarget((prev) => ({
          ...prev,
          [target]: {
            operationId: preservedOpId,
            inspectionId: pending.inspectionId,
            mutation: pending.mutation,
            message: failure.message,
          },
        }));
      }
      return;
    }

    const repairObj = asObject(res.result);
    const repairOpId = asString(repairObj?.id);
    setNotice(null);
    setUncertainRepairByTarget((prev) => ({ ...prev, [target]: null }));
    setReconcileNoticeByTarget((prev) => ({ ...prev, [target]: null }));
    setControlErrorByTarget((prev) => ({ ...prev, [target]: null }));
    if (isValidOperationId(repairOpId)) {
      setRepairOpIdByTarget((prev) => ({ ...prev, [target]: repairOpId }));
      setRepairInspectionLink((prev) => ({
        ...prev,
        [repairOpId]: liveReconcile.evidence.operationId,
      }));
      observeOperationId(repairOpId);
      void loadResource({ kind: "operation", id: repairOpId });
    }
  };

  const handleReloadAll = () => {
    if (!diagnosticsAgentId || !snapshot.connected) return;
    setReconcileNoticeByTarget((prev) => ({ ...prev, [diagnosticsAgentId]: null }));
    void loadResource(query);
    if (diagOpQuery) void loadResource(diagOpQuery);
    if (repairOpQuery) void loadResource(repairOpQuery);
    setClockMs(Date.now());
  };

  const submitControl = async () => {
    if (!pendingControl || !diagnosticsAgentId || !controlReason.trim() || !controlConfirmed) return;
    const target = pendingControl.targetId;
    if (target !== diagnosticsAgentId) {
      setPendingControl(null);
      return;
    }
    const trimmedReason = controlReason.trim();
    const refreshQueries = [{ kind: "diagnostics" as const, id: target }];

    if (pendingControl.kind === "sessionRepair") {
      const bound = pendingControl.boundEvidence;
      const nowMs = Date.now();
      setClockMs(nowMs);
      const liveEval = evaluateFenceRepairEvidence({
        targetAgentId: target,
        actorId: snapshot.actor?.id,
        diagnosticOperation: diagOpState?.value,
        fetchedAtMs: diagOpState?.loadedAt,
        nowMs,
        passiveDiagnostics: state.value,
        supersededOperationIds,
      });
      if (
        !bound ||
        !liveEval.eligible ||
        repairInFlight ||
        activeUncertainRepair ||
        liveEval.evidence.operationId !== bound.operationId ||
        liveEval.evidence.sessionId !== bound.sessionId ||
        liveEval.evidence.expectedFence !== bound.expectedFence
      ) {
        const blockReason = activeUncertainRepair
          ? "A previous fence repair dispatch has an uncertain outcome and must be reconciled first."
          : repairInFlight
            ? "A fence repair operation is already pending for this target."
            : liveEval.eligible
              ? "Fresh diagnostic evidence changed before dispatch."
              : liveEval.reason;
        setControlErrorByTarget((prev) => ({
          ...prev,
          [target]: {
            kind: "sessionRepair",
            message: `Fence repair blocked: ${blockReason} No repair request was sent and no fence cleanup occurred.`,
            outcome: "rejected",
          },
        }));
        setPendingControl(null);
        setControlConfirmed(false);
        return;
      }

      setControlErrorByTarget((prev) => ({ ...prev, [target]: null }));
      setNotice(null);

      const repairMutation: Mutation = {
        kind: "sessionRepair",
        target,
        inspectionID: bound.operationId,
        body: {
          session_id: bound.sessionId,
          expected_fence: bound.expectedFence,
          reason: trimmedReason,
        },
      };

      const res = await executeMutation(repairMutation, { refreshQueries });

      if (!res.ok) {
        setNotice(null);
        const failure = describeRepairDispatchFailure({
          error: res.error,
          errorCode: res.errorCode,
          uncertain: res.uncertain,
          proposalState: res.proposalState,
          operationId: res.operationId,
        });
        if (failure.outcome === "uncertain") {
          setControlErrorByTarget((prev) => ({ ...prev, [target]: null }));
          setUncertainRepairByTarget((prev) => ({
            ...prev,
            [target]: {
              operationId: failure.operationId,
              inspectionId: bound.operationId,
              mutation: repairMutation,
              message: failure.message,
            },
          }));
        } else {
          setUncertainRepairByTarget((prev) => ({ ...prev, [target]: null }));
          setControlErrorByTarget((prev) => ({
            ...prev,
            [target]: {
              kind: "sessionRepair",
              message: failure.message,
              outcome: "rejected",
              operationId: failure.operationId,
            },
          }));
        }
        if (activeTargetRef.current === target) {
          setPendingControl(null);
          setControlConfirmed(false);
        }
        return;
      }

      const repairObj = asObject(res.result);
      const repairOpId = asString(repairObj?.id);
      setNotice(null);
      setUncertainRepairByTarget((prev) => ({ ...prev, [target]: null }));
      setControlErrorByTarget((prev) => ({ ...prev, [target]: null }));
      if (isValidOperationId(repairOpId)) {
        setRepairOpIdByTarget((prev) => ({ ...prev, [target]: repairOpId }));
        setRepairInspectionLink((prev) => ({ ...prev, [repairOpId]: bound.operationId }));
        observeOperationId(repairOpId);
        void loadResource({ kind: "operation", id: repairOpId });
      }
      if (activeTargetRef.current === target) {
        setPendingControl(null);
        setControlReason("");
        setControlConfirmed(false);
      }
      return;
    }

    setControlErrorByTarget((prev) => ({ ...prev, [target]: null }));
    setNotice(null);
    const res = await executeMutation(
      {
        kind: pendingControl.kind,
        target,
        body: { reason: trimmedReason },
      },
      { refreshQueries },
    );
    if (!res.ok) {
      setNotice(null);
      const rawErr = res.error ?? "Founder control request did not complete.";
      setControlErrorByTarget((prev) => ({
        ...prev,
        [target]: {
          kind: pendingControl.kind,
          message: res.uncertain
            ? `Founder control dispatch outcome is uncertain${res.operationId ? ` (operation ${res.operationId})` : ""}: ${rawErr} Reconcile the preserved proposal before retrying.`
            : rawErr,
          outcome: res.uncertain ? "uncertain" : "rejected",
          operationId: res.operationId,
        },
      }));
    }
    if (activeTargetRef.current === target) {
      setPendingControl(null);
      setControlReason("");
      setControlConfirmed(false);
    }
  };

  const selectedAgent = agents.find((a) => asString(a.id) === diagnosticsAgentId);
  const selectedAgentName = asString(selectedAgent?.name) ?? diagnosticsAgentId;
  const diagSummary = evaluation.operationSummary;
  const observedFence = evaluation.observedFence;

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
              onClick={handleReloadAll}
            >
              <RefreshCw size={13} /> Reload
            </button>
            {isFounder && snapshot.connected && (
              <>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={!diagnosticsAgentId || writing || refreshBusyByTarget[diagnosticsAgentId]}
                  onClick={() => void handleRequestFreshInspection()}
                >
                  Request fresh inspection
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={!canOfferRepair}
                  title={repairBlockedReason ?? "Recover exact observed closed-session fence"}
                  onClick={() => {
                    if (!evaluation.eligible || repairInFlight || activeUncertainRepair) return;
                    setPendingControl({
                      kind: "sessionRepair",
                      targetId: diagnosticsAgentId,
                      title: "Recover closed session fence",
                      description:
                        "Recovers only the exact closed-session fence observed in the fresh matching diagnostic result, without force-clearing active work.",
                      boundEvidence: evaluation.evidence,
                    });
                    setControlReason("");
                    setControlConfirmed(false);
                  }}
                >
                  <Wrench size={13} /> Recover fence
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  disabled={!diagnosticsAgentId || writing}
                  onClick={() => {
                    setPendingControl({
                      kind: "runtimeReset",
                      targetId: diagnosticsAgentId,
                      title: "Reset agent runtime",
                      description:
                        "Resets the responsive runtime while preserving identity, sign-in, mode, history, journals and budgets.",
                    });
                    setControlReason("");
                    setControlConfirmed(false);
                  }}
                >
                  <RotateCcw size={13} /> Reset runtime
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  disabled={!diagnosticsAgentId || writing}
                  onClick={() => {
                    setPendingControl({
                      kind: "nativeRestart",
                      targetId: diagnosticsAgentId,
                      title: "Request independent native service restart",
                      description:
                        "Requests restart via the independent Foundation root maintenance receiver. Preserves state and never force-clears work.",
                    });
                    setControlReason("");
                    setControlConfirmed(false);
                  }}
                >
                  <ShieldAlert size={13} /> Native restart
                </button>
              </>
            )}
          </div>
        </div>
      </div>

      {activeUncertainRepair && (
        <div
          className="card"
          style={{ borderColor: "var(--orange)", display: "flex", flexDirection: "column", gap: 8 }}
          role="alert"
          data-testid="repair-dispatch-uncertain"
        >
          <div className="row-between wrap">
            <div className="row wrap small">
              <AlertTriangle size={16} style={{ color: "var(--orange)" }} />
              <strong>Fence repair dispatch outcome uncertain</strong>
              <StateBadge text="uncertain" />
              {activeUncertainRepair.operationId && (
                <span className="mono muted">{activeUncertainRepair.operationId}</span>
              )}
            </div>
            {isFounder && snapshot.connected && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={
                  writing || Boolean(activeUncertainRepair.operationId && !reconcileCheck?.ok)
                }
                title={
                  activeUncertainRepair.operationId
                    ? reconcileCheck?.ok
                      ? `Reconcile exact operation ${activeUncertainRepair.operationId} using fresh diagnostic ${reconcileCheck.evidence.operationId}`
                      : reconcileGateReason ?? "Fresh matching diagnostics required before redispatching"
                    : "Refresh retained proposals"
                }
                onClick={() => void handleReconcileUncertainRepair()}
              >
                <RefreshCw size={12} />{" "}
                {activeUncertainRepair.operationId ? "Reconcile exact repair op" : "Refresh proposals"}
              </button>
            )}
          </div>
          <div className="small">{activeUncertainRepair.message}</div>
          {reconcileGateReason && (
            <div className="small muted" data-testid="repair-reconcile-gate-reason">
              {reconcileGateReason}
            </div>
          )}
        </div>
      )}

      {activeError &&
        (activeError.outcome === "uncertain" ? (
          <div
            className="card"
            style={{ borderColor: "var(--orange)", display: "flex", flexDirection: "column", gap: 6 }}
            role="alert"
            data-testid="control-dispatch-uncertain"
          >
            <div className="row wrap small">
              <AlertTriangle size={16} style={{ color: "var(--orange)" }} />
              <strong>Control dispatch outcome uncertain</strong>
              <StateBadge text="uncertain" />
              {activeError.operationId && <span className="mono muted">{activeError.operationId}</span>}
            </div>
            <div className="small">{activeError.message}</div>
          </div>
        ) : (
          <ErrorNotice message={activeError.message} />
        ))}

      {pendingControl && (
        <div className="card" style={{ borderColor: "var(--orange)" }}>
          <div className="row" style={{ fontWeight: 700, color: "var(--orange)", marginBottom: 6 }}>
            <AlertTriangle size={16} /> Confirm Founder Control · {pendingControl.title}
          </div>
          <p className="small muted" style={{ margin: "0 0 10px" }}>
            {pendingControl.description}
          </p>

          {pendingControl.kind === "sessionRepair" && pendingControl.boundEvidence && (
            <div
              style={{
                border: "1px solid var(--border)",
                borderRadius: 8,
                padding: 10,
                marginBottom: 10,
                display: "flex",
                flexDirection: "column",
                gap: 6,
              }}
              data-testid="repair-bound-evidence"
            >
              <div className="small">
                <strong>Target:</strong> {selectedAgentName}{" "}
                <span className="mono muted">({pendingControl.boundEvidence.targetId})</span>
              </div>
              <div className="small">
                <strong>Fresh diagnostic operation:</strong>{" "}
                <span className="mono">{pendingControl.boundEvidence.operationId}</span>{" "}
                <span className="muted">
                  ({formatRemaining(evaluation.operationSummary?.remainingSeconds)})
                </span>
              </div>
              <div className="small">
                <strong>Closed session ID:</strong>{" "}
                <span className="mono">{pendingControl.boundEvidence.sessionId}</span>{" "}
                <StateBadge text={pendingControl.boundEvidence.sessionState} />{" "}
                <StateBadge text={pendingControl.boundEvidence.recoveryState} />
              </div>
              <div className="small">
                <strong>Canonical expected_fence (SHA256):</strong>{" "}
                <span className="mono" style={{ wordBreak: "break-all" }}>
                  {pendingControl.boundEvidence.expectedFence}
                </span>
              </div>
            </div>
          )}

          {pendingRepairMismatchReason && <ErrorNotice message={pendingRepairMismatchReason} />}

          <div className="field-group" style={{ marginBottom: 10, marginTop: 8 }}>
            <label className="field-label">Reviewed non-secret reason (required)</label>
            <input
              className="input"
              value={controlReason}
              onChange={(e) => setControlReason(e.target.value)}
              placeholder="Explain why this recovery/reset/restart is requested..."
            />
          </div>
          <label className="row small" style={{ marginBottom: 10 }}>
            <input
              type="checkbox"
              checked={controlConfirmed}
              onChange={(e) => setControlConfirmed(e.target.checked)}
            />
            I understand queued/checking is not completion and want to dispatch this exact operation.
          </label>
          <div className="row">
            <button
              type="button"
              className="btn btn-danger btn-sm"
              disabled={
                !controlReason.trim() ||
                !controlConfirmed ||
                writing ||
                Boolean(pendingRepairMismatchReason)
              }
              onClick={() => void submitControl()}
            >
              Confirm &amp; dispatch
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                setPendingControl(null);
                setControlReason("");
                setControlConfirmed(false);
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {isFounder && diagnosticsAgentId && (
        <div
          className="card"
          style={{ display: "flex", flexDirection: "column", gap: 12 }}
          data-testid="fence-repair-panel"
        >
          <div className="row-between wrap">
            <strong>Closed-session fence repair</strong>
            <div className="row wrap">
              {diagSummary?.state && <StateBadge text={diagSummary.state} />}
              {activeDiagnosticOpId && diagOpQuery && (
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={!snapshot.connected || diagOpState?.loading}
                  onClick={() => {
                    setReconcileNoticeByTarget((prev) => ({
                      ...prev,
                      [diagnosticsAgentId]: null,
                    }));
                    void loadResource(diagOpQuery);
                    setClockMs(Date.now());
                  }}
                >
                  <RefreshCw size={12} /> Check inspection
                </button>
              )}
            </div>
          </div>

          <div className="row wrap" style={{ gap: 8 }}>
            <input
              className="input"
              style={{ maxWidth: 320 }}
              aria-label="Diagnostic inspection operation ID"
              value={lookupInputByTarget[diagnosticsAgentId] ?? ""}
              onChange={(e) =>
                setLookupInputByTarget((prev) => ({
                  ...prev,
                  [diagnosticsAgentId]: e.target.value,
                }))
              }
              placeholder="Look up diagnostic operation ID (agent_operation_...)"
            />
            <button
              type="button"
              className="btn btn-sm"
              disabled={!snapshot.connected || !(lookupInputByTarget[diagnosticsAgentId] ?? "").trim()}
              onClick={() => void handleLookupInspection()}
            >
              <Search size={12} /> Load inspection
            </button>
          </div>

          {diagOpState?.failure && (
            <ErrorNotice message={`Could not load diagnostic inspection: ${diagOpState.failure}`} />
          )}

          {diagSummary && (
            <div
              style={{
                border: "1px solid var(--border)",
                borderRadius: 8,
                padding: 10,
                display: "flex",
                flexDirection: "column",
                gap: 6,
              }}
            >
              <div className="row wrap small">
                <span>
                  Inspection: <strong className="mono">{diagSummary.id ?? activeDiagnosticOpId}</strong>
                </span>
                {diagSummary.resultCode && (
                  <span className="badge badge-neutral mono">{diagSummary.resultCode}</span>
                )}
                {diagSummary.workSlot && (
                  <span>
                    Work slot: <strong>{diagSummary.workSlot}</strong>
                  </span>
                )}
                {diagSummary.expiresAt !== undefined && (
                  <span className="muted">{formatRemaining(diagSummary.remainingSeconds)}</span>
                )}
              </div>
              <div className="row wrap small muted">
                <EntityTimestamp seconds={diagSummary.capturedAt} label="Server captured" />
                <span>·</span>
                <EntityTimestamp seconds={diagSummary.serverObservedAt} label="Server observed" />
                <span>·</span>
                <EntityTimestamp seconds={diagSummary.expiresAt} label="Expires" />
              </div>

              {observedFence ? (
                <div className="small" style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                  <div className="row wrap">
                    <span>
                      Session: <strong className="mono">{observedFence.sessionId ?? "missing"}</strong>
                    </span>
                    {observedFence.sessionState && <StateBadge text={observedFence.sessionState} />}
                    {observedFence.recoveryState && <StateBadge text={observedFence.recoveryState} />}
                    <span>
                      Cleanup proven:{" "}
                      <strong>{observedFence.cleanupProven === true ? "Yes" : "No"}</strong>
                    </span>
                  </div>
                  <div className="mono muted" style={{ wordBreak: "break-all" }}>
                    Fence SHA256: {observedFence.fingerprint ?? "missing"}
                  </div>
                </div>
              ) : (
                diagSummary.state === "refreshed" && (
                  <div className="small muted">No active session fence reported in this inspection.</div>
                )
              )}
            </div>
          )}

          {evaluation.eligible && !repairInFlight && !activeUncertainRepair ? (
            <div className="small" style={{ color: "var(--accent)" }}>
              Fresh matching closed-session fence verified for {selectedAgentName}. Repair will bind{" "}
              <span className="mono">{evaluation.evidence.sessionId}</span> and its canonical SHA256
              expected_fence.
            </div>
          ) : (
            <div className="small muted" data-testid="repair-gate-reason">
              {repairBlockedReason}
            </div>
          )}

          {repairOutcome && repairOutcome.targetId === diagnosticsAgentId && (
            <div
              style={{
                border: "1px solid var(--border)",
                borderRadius: 8,
                padding: 10,
                display: "flex",
                flexDirection: "column",
                gap: 8,
              }}
              data-testid="repair-operation-status"
            >
              <div className="row-between wrap">
                <div className="row wrap small">
                  <strong>Repair operation</strong>
                  <span className="mono">{repairOutcome.operationId}</span>
                  <StateBadge text={repairOutcome.state} />
                  {repairOutcome.resultCode && (
                    <span className="badge badge-neutral mono">{repairOutcome.resultCode}</span>
                  )}
                </div>
                {repairOpQuery && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={!snapshot.connected || repairOpState?.loading}
                    onClick={() => void loadResource(repairOpQuery)}
                  >
                    <RefreshCw size={12} /> Check repair status
                  </button>
                )}
              </div>

              {repairOutcome.tone === "rejected" ||
              repairOutcome.tone === "operator-required" ||
              repairOutcome.tone === "expired" ? (
                <ErrorNotice message={`${repairOutcome.headline}: ${repairOutcome.detail}`} />
              ) : (
                <div className="small">
                  <strong>{repairOutcome.headline}:</strong> {repairOutcome.detail}
                </div>
              )}

              {repairOutcome.sessionId && (
                <div className="small muted mono" style={{ wordBreak: "break-all" }}>
                  session_id={repairOutcome.sessionId}
                  {repairOutcome.expectedFence ? ` · expected_fence=${repairOutcome.expectedFence}` : ""}
                </div>
              )}
            </div>
          )}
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
                ((asArray(health?.problems) as JSONObject[]) ?? []).filter(
                  (p) => !asNumber(p.resolved_at),
                );
              const displayName =
                asString(obj?.agent_name) ?? asString(obj?.name) ?? diagnosticsAgentId;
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
                  {reasonText && (
                    <p className="small" style={{ margin: 0 }}>
                      {reasonText}
                    </p>
                  )}
                  <div className="row wrap small muted">
                    <EntityTimestamp
                      seconds={asNumber(obj?.server_time) ?? asNumber(obj?.observed_at)}
                      label="Server clock"
                    />
                    <span>·</span>
                    <EntityTimestamp
                      seconds={asNumber(obj?.target_clock_time) ?? asNumber(health?.observed_at)}
                      label="Target clock"
                    />
                    <span>·</span>
                    <EntityTimestamp
                      seconds={asNumber(obj?.last_heartbeat_at) ?? asNumber(obj?.last_seen)}
                      label="Last heartbeat"
                    />
                    <span>
                      · Pending replies: <strong>{asNumber(obj?.pending_replies) ?? 0}</strong>
                    </span>
                  </div>
                  {activeProblems.length > 0 && (
                    <ErrorNotice
                      message={`Active component problems: ${activeProblems.map((p) => asString(p.message) ?? asString(p.code) ?? "").join("; ")}`}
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
