import { useEffect, useRef, useState } from "react";
import { LifeBuoy } from "lucide-react";
import type { JSONObject, Mutation, ProposalRecord } from "@shared/types";
import { asString, identityBindingsEqual, isOutcomeUnknown } from "@shared/types";
import {
  isUnresolvedRecoveryState,
  readRecoveryReceipt,
  selectRetainedRecoveryProposal,
  type RecoveryReceipt,
} from "@shared/agentRecovery";
import { useApp } from "../state/AppContext";
import { StateBadge } from "./Common";

type Attempt = Pick<ProposalRecord, "id" | "binding" | "mutation" | "state" | "result">;
type VerificationTrack = { key: string; highest: RecoveryReceipt; failed: boolean };

// Mounted with a binding + target key. A selection change closes confirmation and stops polling.
export function AgentRecovery({ agent }: { agent: JSONObject }) {
  const { snapshot, executeMutation, proposals, writing, loadResource, getResource } = useApp();
  const target = asString(agent.id) ?? "";
  const requester = snapshot.actor?.id ?? "";
  const name = asString(agent.name) || target;
  const supported = snapshot.availableCommands.includes("agent recover-work");
  const authorized = Boolean(
    target && snapshot.connected && snapshot.actor?.active && snapshot.actor.founder &&
    snapshot.binding && !agent.founder && target !== requester,
  );
  const targetEligible = authorized && supported && agent.active === true && agent.banned !== true &&
    agent.founder === false;
  const eligible = targetEligible && agent.mode === "ai";
  const [confirmation, setConfirmation] = useState<string>();
  const [submitted, setSubmitted] = useState<Attempt>();
  const [refresh, setRefresh] = useState(0);
  const [failedKey, setFailedKey] = useState<string>();
  const trackRef = useRef<VerificationTrack | undefined>(undefined);

  const localAttempt = submitted && snapshot.binding &&
    submitted.mutation.kind === "agentRecovery" && submitted.mutation.target === target &&
    identityBindingsEqual(snapshot.binding, submitted.binding)
    ? submitted
    : undefined;
  const matching = snapshot.binding
    ? proposals.filter((p) =>
      p.mutation.kind === "agentRecovery" && p.mutation.target === target &&
      identityBindingsEqual(snapshot.binding!, p.binding))
    : [];
  const retained = selectRetainedRecoveryProposal(matching, snapshot.binding, target, localAttempt?.id);
  const submittedInStore = localAttempt ? matching.some((p) => p.id === localAttempt.id) : false;
  const attempt: Attempt | undefined = localAttempt && !submittedInStore
    ? localAttempt
    : retained && localAttempt && retained.id === localAttempt.id &&
        isUnresolvedRecoveryState(retained.state) && !isUnresolvedRecoveryState(localAttempt.state)
      ? localAttempt
      : retained ?? localAttempt;
  const actionKey = [target, attempt?.id, attempt?.state].join(":");
  const confirming = confirmation === actionKey;
  const reason = asString(attempt?.mutation.body?.reason) ?? "";
  const accepted = attempt?.state === "accepted";
  const inDoubt = isUnresolvedRecoveryState(attempt?.state);
  const canReconcile = inDoubt && targetEligible && Boolean(attempt && reason.trim());
  const canAct = inDoubt ? canReconcile : eligible;
  const original = accepted ? readRecoveryReceipt(attempt.result, requester, target, reason) : undefined;
  const originalKey = original ? [attempt?.id ?? "", original.id, requester, target, reason].join("\0") : undefined;
  const status = original && getResource({ kind: "operation", id: original.id });

  let receipt = original;
  if (original && originalKey) {
    let track = trackRef.current;
    if (!track || track.key !== originalKey) {
      track = { key: originalKey, highest: original, failed: false };
      trackRef.current = track;
    }
    if (track.failed || failedKey === originalKey) {
      track.failed = true;
      receipt = undefined;
    } else if (status?.value !== undefined) {
      const next = readRecoveryReceipt(status.value, requester, target, reason, track.highest);
      if (next) {
        track.highest = next;
        receipt = next;
      } else {
        track.failed = true;
        receipt = undefined;
      }
    }
  } else {
    trackRef.current = undefined;
  }

  const invalid = accepted && !receipt;
  const pendingId = authorized && original?.pending && receipt?.pending ? original.id : undefined;
  const finalId = authorized && receipt && !receipt.pending ? receipt.id : undefined;

  useEffect(() => {
    if (!canAct || invalid || receipt?.pending) setConfirmation(undefined);
  }, [canAct, invalid, receipt?.pending]);

  useEffect(() => {
    if (!pendingId || !originalKey) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const response = await loadResource({ kind: "operation", id: pendingId });
      if (stopped || response.failure) return;
      const track = trackRef.current;
      if (track && track.key === originalKey && response.value !== undefined) {
        const next = readRecoveryReceipt(response.value, requester, target, reason, track.highest);
        if (!next) {
          track.failed = true;
          setFailedKey(originalKey);
          return;
        }
        track.highest = next;
        if (!next.pending) return;
      }
      timer = setTimeout(poll, 5000);
    };
    void poll();
    return () => { stopped = true; clearTimeout(timer); };
  }, [pendingId, originalKey, requester, target, reason, loadResource, refresh]);

  useEffect(() => {
    if (finalId) void loadResource({ kind: "diagnostics", id: target });
  }, [finalId, target, loadResource]);

  if (!authorized) return null;

  const submit = async () => {
    if (writing || !canAct || receipt?.pending || invalid || !snapshot.binding) return;
    const binding = snapshot.binding;
    const mutation: Mutation = inDoubt && attempt ? attempt.mutation : {
      kind: "agentRecovery", target, body: { reason: "Recover the selected agent using current diagnostic evidence." },
    };
    const id = inDoubt && attempt ? attempt.id : `ui_${crypto.randomUUID()}`;
    setConfirmation(undefined);
    const response = await executeMutation(mutation, { operationId: id });
    if (!response.ignoredBusy) {
      // Preserve the original ID even if the HTTP response or proposal refresh was lost.
      const rejected = !isOutcomeUnknown({
        code: response.code ?? "", message: response.error ?? "", retryable: !!response.retryable,
      });
      setSubmitted({
        id,
        binding,
        mutation,
        state: response.ok ? "accepted" : rejected ? "rejected" : "uncertain",
        result: response.result,
      });
    }
  };

  return (
    <div className="card" aria-label="Agent recovery">
      <div className="row-between wrap">
        <div className="row"><LifeBuoy size={16} /><strong>Recovery for {name}</strong></div>
        {!supported ? (
          <span className="small muted">Update the connected CLI to use Recover Agent.</span>
        ) : !canAct ? (
          <span className="small muted">Recovery requires an active agent in AI mode.</span>
        ) : !confirming && (
          <button type="button" className="btn btn-primary btn-sm"
            disabled={writing || invalid || receipt?.pending} onClick={() => setConfirmation(actionKey)}>
            {inDoubt ? "Reconcile original request" : "Recover Agent"}
          </button>
        )}
      </div>
      {confirming && canAct && (
        <div role="group" aria-label="Confirm agent recovery">
          <p className="small">
            {inDoubt ? "Resubmit only the original request for " : "Request recovery for "}
            <strong>{name}</strong> <span className="mono">({target})</span>?
            {" "}Foundation selects the action. It may authorize a fresh AI review using credits,
            reset the runtime or restart this agent’s services. Existing approvals and holds stay in effect.
          </p>
          <div className="row">
            <button type="button" className="btn btn-danger btn-sm"
              disabled={writing || invalid || receipt?.pending} onClick={() => void submit()}>
              {inDoubt ? "Confirm exact replay" : "Confirm recovery"}
            </button>
            <button type="button" className="btn btn-sm" onClick={() => setConfirmation(undefined)}>Cancel</button>
          </div>
        </div>
      )}
      {inDoubt && <p role="status" className="small">No confirmed receipt yet. Keep the original request.</p>}
      {invalid && <p role="alert">Recovery could not be verified. Review the retained request before continuing.</p>}
      {receipt && (
        <div className="row wrap small" role="status" style={{ marginTop: 8 }}>
          <strong>{receipt.action}</strong><StateBadge text={receipt.state} />
          <span>{receipt.detail}</span>
          <span className="mono muted">{receipt.id}</span>
          {receipt.pending && status?.failure && (
            <button type="button" className="btn btn-sm" disabled={status.loading}
              onClick={() => setRefresh((n) => n + 1)}>Status unavailable. Check again</button>
          )}
        </div>
      )}
    </div>
  );
}
