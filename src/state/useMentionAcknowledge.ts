import { useCallback, useRef, useState } from "react";
import type { JSONObject, ReadQuery } from "@shared/types";
import { isOutcomeUnknown } from "@shared/types";
import {
  buildMentionAcknowledgeMutation,
  extractMentionInfo,
  formatMentionAcknowledgeError,
  type MentionDispositionState,
  type MentionTargetInfo,
} from "@shared/mentions";
import { useApp } from "./AppContext";

function createMentionOperationId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return `ui_mention_${globalThis.crypto.randomUUID()}`;
  }
  return `ui_mention_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export interface UseMentionAcknowledgeOptions {
  extraRefreshQueries?: (info: MentionTargetInfo) => ReadQuery[];
}

export function useMentionAcknowledge(options?: UseMentionAcknowledgeOptions) {
  const { executeMutation, notice, setNotice } = useApp();
  const [handlingKey, setHandlingKey] = useState<string | null>(null);
  const [mentionError, setMentionError] = useState<string | null>(null);
  const handlingRef = useRef<string | null>(null);
  const pendingOpIdsRef = useRef<Map<string, string>>(new Map());
  const lastNoticeRef = useRef<string | null>(null);
  const extraRefreshRef = useRef(options?.extraRefreshQueries);
  extraRefreshRef.current = options?.extraRefreshQueries;

  const clearMentionError = useCallback(() => {
    setMentionError(null);
    if (lastNoticeRef.current && notice === lastNoticeRef.current) {
      setNotice(null);
    }
    lastNoticeRef.current = null;
  }, [notice, setNotice]);

  const acknowledgeMention = useCallback(
    async (mention: JSONObject, state: MentionDispositionState = "handled") => {
      const info = extractMentionInfo(mention);
      const mutation = buildMentionAcknowledgeMutation(mention, state);
      if (!mutation || !info.entryId || info.generation === undefined) {
        const msg = "Cannot handle mention: missing entry ID or displayed generation.";
        setMentionError(msg);
        lastNoticeRef.current = msg;
        setNotice(msg);
        return { ok: false as const, error: msg };
      }

      const key = `${info.entryId}:${info.generation}`;
      if (handlingRef.current !== null) {
        return { ok: false as const, error: "A mention update is already in progress." };
      }

      const opKey = `${key}:${state}`;
      const operationId = pendingOpIdsRef.current.get(opKey) ?? createMentionOperationId();
      pendingOpIdsRef.current.set(opKey, operationId);
      handlingRef.current = key;
      setHandlingKey(key);
      setMentionError(null);

      try {
        const extra = extraRefreshRef.current?.(info) ?? [];
        const refreshQueries: ReadQuery[] = [{ kind: "mentions" }, ...extra];
        const res = await executeMutation(mutation, {
          operationId,
          refreshQueries,
          refreshOnError: true,
          suppressErrorNotice: true,
        });

        if (res.ok) {
          pendingOpIdsRef.current.delete(opKey);
          if (lastNoticeRef.current) {
            setNotice(null);
            lastNoticeRef.current = null;
          }
          return res;
        }
        if (res.ignoredBusy) {
          pendingOpIdsRef.current.delete(opKey);
          return res;
        }

        const errorCode = res.errorCode ?? res.code;
        const unknownOutcome =
          res.retryable === true ||
          !errorCode ||
          isOutcomeUnknown({
            code: errorCode,
            message: res.error ?? "",
            retryable: false,
          });
        if (!unknownOutcome) {
          pendingOpIdsRef.current.delete(opKey);
        }

        const formatted = formatMentionAcknowledgeError({
          entryId: info.entryId,
          generation: info.generation,
          code: errorCode,
          error: res.error,
        });
        setMentionError(formatted);
        lastNoticeRef.current = formatted;
        setNotice(formatted);
        return res;
      } finally {
        handlingRef.current = null;
        setHandlingKey(null);
      }
    },
    [executeMutation, setNotice],
  );

  return {
    handlingKey,
    mentionError,
    clearMentionError,
    acknowledgeMention,
  };
}
