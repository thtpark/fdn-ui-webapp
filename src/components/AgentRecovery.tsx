import { useEffect, useState } from "react";
import { LifeBuoy } from "lucide-react";
import type { JSONObject, Mutation, ProposalRecord } from "@shared/types";
import { asString, identityBindingsEqual, isOutcomeUnknown } from "@shared/types";
import { readRecoveryReceipt } from "@shared/agentRecovery";
import { useApp } from "../state/AppContext";
import { StateBadge } from "./Common";

type Attempt = Pick<ProposalRecord, "id" | "mutation" | "state" | "result">;

// Mounted with a binding + target key. A selection change closes confirmation and stops polling.
export function AgentRecovery({ agent }: { agent: JSONObject }) {
  const { snapshot, executeMutation, proposals, writing, loadResource, getResource } = useApp();
  const target = asString(agent.id) ?? "";
  const requester = snapshot.actor?.id ?? "";
  const name = asString(agent.name) || target;
  const supported = snapshot.availableCommands.includes("agent recover-work");
  const eligible = supported && agent.active === true && agent.banned !== true &&
    agent.mode === "ai" && agent.founder === false && target !== requester;
  const [confirmation, setConfirmation] = useState<string>();
  const [submitted, setSubmitted] = useState<Attempt>();
  const [refresh, setRefresh] = useState(0);
  const retained = proposals.find((p) =>
    p.mutation.kind === "agentRecovery" && p.mutation.target === target &&
    snapshot.binding && identityBindingsEqual(snapshot.binding, p.binding));
  const attempt = submitted && !proposals.some((p) => p.id === submitted.id) ? submitted : retained ?? submitted;
  const actionKey = [target, attempt?.id, attempt?.state].join(":");
  const confirming = confirmation === actionKey;
  const reason = asString(attempt?.mutation.body?.reason) ?? "";
  const accepted = attempt?.state === "accepted";
  const original = accepted ? readRecoveryReceipt(attempt.result, requester, target, reason) : undefined;
  const status = original && getResource({ kind: "operation", id: original.id });
  const receipt = status?.value === undefined ? original :
    readRecoveryReceipt(status.value, requester, target, reason, original);
  const inDoubt = attempt?.state === "uncertain" || attempt?.state === "sending";
  const invalid = accepted && !receipt;
  const pendingId = original?.pending && receipt?.pending ? original.id : undefined;
  const finalId = receipt && !receipt.pending ? receipt.id : undefined;

  useEffect(() => {
    if (!eligible) setConfirmation(undefined);
  }, [eligible]);

  useEffect(() => {
    if (!pendingId) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const response = await loadResource({ kind: "operation", id: pendingId });
      if (!stopped && !response.failure) timer = setTimeout(poll, 5000);
    };
    void poll();
    return () => { stopped = true; clearTimeout(timer); };
  }, [pendingId, loadResource, refresh]);

  useEffect(() => {
    if (finalId) void loadResource({ kind: "diagnostics", id: target });
  }, [finalId, target, loadResource]);

  if (!target || !snapshot.connected || !snapshot.actor?.active || !snapshot.actor.founder ||
      !snapshot.binding || agent.founder || target === requester) return null;

  const submit = async () => {
    if (writing || !eligible || receipt?.pending || invalid) return;
    const mutation: Mutation = inDoubt ? attempt.mutation : {
      kind: "agentRecovery", target, body: { reason: "Recover the selected agent using current diagnostic evidence." },
    };
    const id = inDoubt ? attempt.id : `ui_${crypto.randomUUID()}`;
    setConfirmation(undefined);
    const response = await executeMutation(mutation, { operationId: id });
    if (!response.ignoredBusy) {
      // Preserve the original ID even if the HTTP response or proposal refresh was lost.
      const rejected = !isOutcomeUnknown({
        code: response.code ?? "", message: response.error ?? "", retryable: !!response.retryable,
      });
      setSubmitted({ id, mutation, state: response.ok ? "accepted" : rejected ? "rejected" : "uncertain",
        result: response.result });
    }
  };

  return (
    <div className="card" aria-label="Agent recovery">
      <div className="row-between wrap">
        <div className="row"><LifeBuoy size={16} /><strong>Recovery for {name}</strong></div>
        {!supported ? (
          <span className="small muted">Update the connected CLI to use Recover Agent.</span>
        ) : !eligible ? (
          <span className="small muted">Recovery requires an active agent in AI mode.</span>
        ) : !confirming && (
          <button type="button" className="btn btn-primary btn-sm"
            disabled={writing || invalid || receipt?.pending} onClick={() => setConfirmation(actionKey)}>
            {inDoubt ? "Reconcile original request" : "Recover Agent"}
          </button>
        )}
      </div>
      {confirming && eligible && (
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
