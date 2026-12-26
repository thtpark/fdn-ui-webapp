import { describe, expect, it } from "vitest";
import type { JSONObject } from "../shared/types";
import {
  inboxAlertCategoryLabel,
  inboxAlertProvider,
  inboxMessageContent,
  inboxMessageId,
  inboxMessageIsUnread,
  inboxMessageKindLabel,
  inboxMessageSenderId,
  isProtectedInboxAlert,
  partitionInboxMessages,
} from "../shared/inbox";

const FOUNDER_ID = "agent_11111111111111111111111111111111";
const WORKER_ID = "agent_22222222222222222222222222222222";
const DELEGATE_ID = "agent_33333333333333333333333333333333";

describe("shared/inbox partitioning and isolation", () => {
  it("separates three ordinary messages from one protected help alert without duplicates", () => {
    const payload: JSONObject = {
      items: [
        {
          id: "message_ord_1",
          sender_id: WORKER_ID,
          recipient_id: FOUNDER_ID,
          kind: "direct",
          origin: "ai",
          state: "pending",
          body: "Build passed on the staging branch.",
          created_at: 1700000100,
        },
        {
          id: "message_ord_2",
          sender_id: DELEGATE_ID,
          recipient_id: FOUNDER_ID,
          kind: "request",
          origin: "human",
          state: "pending",
          body: "Please inspect the queued release readiness task.",
          request: {
            action: { kind: "work", project_id: "project_1", task_id: "task_1" },
            state: "pending",
          },
          created_at: 1700000200,
        },
        {
          id: "message_ord_3",
          sender_id: WORKER_ID,
          recipient_id: FOUNDER_ID,
          kind: "direct",
          origin: "service",
          state: "pending",
          body: "Accepted operational request and queued verification.",
          request_update: {
            request_id: "message_req_0",
            state: "accepted",
            reason: "Ready to proceed",
          },
          created_at: 1700000300,
        },
        // Duplicate of message_ord_1 must be deduplicated
        {
          id: "message_ord_1",
          sender_id: WORKER_ID,
          recipient_id: FOUNDER_ID,
          kind: "direct",
          origin: "ai",
          state: "pending",
          body: "Build passed on the staging branch.",
          created_at: 1700000100,
        },
        {
          id: "message_help_0001",
          sender_id: WORKER_ID,
          recipient_id: FOUNDER_ID,
          kind: "session",
          origin: "service",
          urgent: true,
          state: "pending",
          body: "Provider sign-in required for codex.",
          help: {
            mode: "tmux",
            purpose: "authentication",
            provider: "codex",
            reason: "Codex login expired",
          },
          created_at: 1700000400,
        },
      ],
    };

    const result = partitionInboxMessages(payload, FOUNDER_ID);
    expect(result.ordinary.map(inboxMessageId)).toEqual([
      "message_ord_3",
      "message_ord_2",
      "message_ord_1",
    ]);
    expect(result.alerts.map(inboxMessageId)).toEqual(["message_help_0001"]);
    expect(result.totalScoped).toBe(4);
    expect(inboxAlertProvider(result.alerts[0])).toBe("codex");
    expect(inboxAlertCategoryLabel(result.alerts[0])).toBe("Sign-in alert");
    expect(inboxMessageKindLabel(result.ordinary[0])).toBe("Request update");
    expect(inboxMessageKindLabel(result.ordinary[1])).toBe("Request");
    expect(inboxMessageKindLabel(result.ordinary[2])).toBeUndefined();
  });

  it("classifies preview help_scope alerts and fdn protected handoff kinds accurately", () => {
    const helpScopeAlert = {
      id: "msg_preview_help",
      from: WORKER_ID,
      to: FOUNDER_ID,
      body: "Copilot session expired.",
      help_scope: { kind: "provider_sign_in", provider: "copilot", mode: "tmux" },
    };
    const authRefreshAlert = {
      id: "message_auth_refresh",
      sender_id: FOUNDER_ID,
      recipient_id: WORKER_ID,
      kind: "authentication-refresh",
      body: "Please refresh antigravity auth.",
      authentication_refresh: { provider: "antigravity", reason: "Fresh sign-in" },
    };
    const permissionAlert = {
      id: "message_perm_1",
      sender_id: WORKER_ID,
      recipient_id: FOUNDER_ID,
      kind: "permission",
      origin: "service",
      body: "OS permission required for display capture.",
    };
    const ordinaryPreview = {
      id: "msg_preview_plain",
      from: WORKER_ID,
      to: FOUNDER_ID,
      body: "Ordinary preview direct message.",
      help_scope: null,
    };

    expect(isProtectedInboxAlert(helpScopeAlert)).toBe(true);
    expect(inboxAlertProvider(helpScopeAlert)).toBe("copilot");
    expect(inboxMessageSenderId(helpScopeAlert)).toBe(WORKER_ID);

    expect(isProtectedInboxAlert(authRefreshAlert)).toBe(true);
    expect(inboxAlertProvider(authRefreshAlert)).toBe("antigravity");

    expect(isProtectedInboxAlert(permissionAlert)).toBe(true);
    expect(inboxAlertCategoryLabel(permissionAlert)).toBe("Permission alert");

    expect(isProtectedInboxAlert(ordinaryPreview)).toBe(false);
  });

  it("enforces strict recipient isolation and excludes runtime control messages", () => {
    const mixed: JSONObject = {
      items: [
        {
          id: "message_for_founder",
          sender_id: WORKER_ID,
          recipient_id: FOUNDER_ID,
          kind: "direct",
          body: "Founder-only update.",
          created_at: 100,
        },
        {
          id: "message_for_worker",
          sender_id: FOUNDER_ID,
          recipient_id: WORKER_ID,
          kind: "direct",
          body: "Worker-only instructions.",
          created_at: 200,
        },
        {
          id: "msg_preview_other",
          from: DELEGATE_ID,
          to: WORKER_ID,
          body: "Preview message for worker.",
          created_at: 250,
        },
        {
          id: "message_runtime_control",
          sender_id: FOUNDER_ID,
          recipient_id: FOUNDER_ID,
          kind: "agent-operation",
          agent_operation: { id: "agent_operation_1", kind: "diagnostics" },
          body: "Protected runtime control.",
          created_at: 300,
        },
      ],
    };

    const founderView = partitionInboxMessages(mixed, FOUNDER_ID);
    expect(founderView.ordinary.map(inboxMessageId)).toEqual(["message_for_founder"]);
    expect(founderView.alerts).toEqual([]);

    const workerView = partitionInboxMessages(mixed, WORKER_ID);
    expect(workerView.ordinary.map(inboxMessageId)).toEqual([
      "msg_preview_other",
      "message_for_worker",
    ]);
    expect(workerView.alerts).toEqual([]);

    const disconnectedView = partitionInboxMessages(mixed, undefined);
    expect(disconnectedView.totalScoped).toBe(0);
  });

  it("handles empty/attachment-only bodies and read-only unread indicators", () => {
    expect(
      inboxMessageContent({ id: "m1", body: "", attachments: [{ id: "file_1" }] }),
    ).toBe("(Attachment only)");
    expect(inboxMessageContent({ id: "m2", body: "   " })).toBe("(No message content)");
    expect(inboxMessageIsUnread({ id: "m3", state: "pending" })).toBe(true);
    expect(inboxMessageIsUnread({ id: "m4", state: "pending", read_at: 1700000001 })).toBe(false);
    expect(inboxMessageIsUnread({ id: "m5", handled: true })).toBe(false);
    expect(inboxMessageIsUnread({ id: "m6", state: "handled" })).toBe(false);
  });
});
