import type {
  CLIResponse,
  JSONObject,
  JSONValue,
  Mutation,
  ObservationEvent,
  ReadQuery,
} from "./types.js";
import { asArray, asBool, asNumber, asObject, asString, entityIdOf, extractItems } from "./types.js";
import { historyArguments, historyPrefix, historyVersion, type HistoryEntry } from "./versionHistory.js";
import {
  MAX_NOTE_CONTENT_BYTES,
  queryKey,
  utf8ByteLength,
  validateNoteChangeReason,
  validateTaskVerifyBody,
} from "./commands.js";
import { parseNoteReference } from "./entityReference.js";
import { isValidCommentReplyParentId } from "./discussion.js";
import { canSupportTask, checkedRoutes, completionMode, pendingSupport, supportInput, supportRoutes } from "./taskCoordination.js";
import { DEFAULT_TASK_PRIORITY_RANK } from "./taskDetail.js";

export const PREVIEW_IDS = {
  mira: "agent_11111111111111111111111111111111",
  atlas: "agent_22222222222222222222222222222222",
  ember: "agent_33333333333333333333333333333333",
  project: "project_44444444444444444444444444444444",
  foundationProject: "project_foundation",
  adhocProject: "project_adhoc",
  taskOnboarding: "task_55555555555555555555555555555555",
  taskChecklist: "task_66666666666666666666666666666666",
  taskBrief: "task_77777777777777777777777777777777",
  taskTelemetry: "task_88888888888888888888888888888888",
  taskRelease: "task_99999999999999999999999999999999",
  run1: "run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  entry1: "entry_000000000000000000000000000003e8",
  atlasRoom: "room_dm_11111111111111111111111111111111_22222222222222222222222222222222",
  emberRoom: "room_dm_11111111111111111111111111111111_33333333333333333333333333333333",
  groupRoom: "room_cccccccccccccccccccccccccccccccc",
  projectRoom: "room_project_44444444444444444444444444444444",
  fileChart: "file_10101010101010101010101010101010",
  fileSpec: "file_20202020202020202020202020202020",
  fileReport: "file_30303030303030303030303030303030",
  pub1: "pub_40404040404040404040404040404040",
  pub2: "pub_50505050505050505050505050505050",
  pubVer1: "pubver_41414141414141414141414141414141",
  repoFieldwork: "repository_11111111111111111111111111111111",
  repoTools: "repository_22222222222222222222222222222222",
  repoBench: "repository_33333333333333333333333333333333",
  productCli: "product_11111111111111111111111111111111",
  productHelper: "product_22222222222222222222222222222222",
  productEmptyReleases: "product_33333333333333333333333333333333",
  build1: "build_11111111111111111111111111111111",
  build2: "build_22222222222222222222222222222222",
  release1: "release_11111111111111111111111111111111",
  release2: "release_22222222222222222222222222222222",
  release3: "release_33333333333333333333333333333333",
  workspaceFieldwork: "workspace_61616161616161616161616161616161",
  workspaceChecklist: "workspace_62626262626262626262626262626262",
};

function makeHexId(prefix: string, seed: number): string {
  return `${prefix}_${seed.toString(16).padStart(32, "0")}`;
}

const TERMINAL_STATUSES = new Set(["done", "cancelled", "wont-do"]);

function truncateUtf8Bytes(text: string, maxBytes: number): string {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return `${new TextDecoder("utf-8").decode(bytes.subarray(0, end))}…`;
}

function formatAcceptedSupportEvidence(child: JSONObject): string | undefined {
  if (asString(child.status) !== "done") return undefined;
  const resultObj = asObject(child.result);
  if (!resultObj) return undefined;
  const summary = asString(resultObj.summary) ?? "";
  const rawEvidence = resultObj.evidence;
  const items: string[] = [];
  if (Array.isArray(rawEvidence)) {
    for (const entry of rawEvidence) {
      const text = asString(entry);
      if (text !== undefined) items.push(text);
    }
  } else {
    const text = asString(rawEvidence);
    if (text !== undefined && text.length > 0) items.push(text);
  }
  let combined = summary;
  if (items.length > 0) {
    combined = combined ? `${combined}\n${items.join("\n")}` : items.join("\n");
  }
  return combined ? truncateUtf8Bytes(combined, 1024) : undefined;
}

function buildSupportSummary(prior: JSONObject, child: JSONObject): JSONObject {
  const link = asObject(child.support_for);
  const status = asString(child.status) ?? asString(prior.status) ?? "draft";
  const evidence = formatAcceptedSupportEvidence(child);
  let escalation = asString(link?.escalation) ?? "";
  if (status === "done") {
    escalation = "";
  } else if (TERMINAL_STATUSES.has(status)) {
    escalation = "Support ended without acceptance. The delegate must replace or dismiss this request.";
  } else if (asBool(child.unsafe_retry) === true || Boolean(child.waiting) || status === "paused") {
    escalation = "The supporter needs a decision before continuing.";
  } else if ((asNumber(child.rework_count) ?? 0) >= 2 || (asNumber(child.failures) ?? 0) >= 2) {
    escalation = "Repeated attempts need delegate review.";
  }
  const next: JSONObject = {
    ...prior,
    task_id: asString(child.id) ?? prior.task_id,
    capability: asString(link?.capability) ?? prior.capability,
    outcome: asString(child.title) ?? prior.outcome,
    status,
    priority: child.priority ?? prior.priority,
    assignee_id: asString(child.assignee_id) ?? "",
    escalation,
    priority_override: asBool(link?.priority_override) ?? false,
  };
  if (evidence !== undefined) {
    next.evidence = evidence;
  } else {
    delete next.evidence;
  }
  return next;
}

export class PreviewCLIEngine {
  private agents: JSONObject[] = [];
  private projects: JSONObject[] = [];
  private tasks: JSONObject[] = [];
  private rooms: JSONObject[] = [];
  private roomMessages: JSONObject[] = [];
  private messages: JSONObject[] = [];
  private entries: JSONObject[] = [];
  private mentions: JSONObject[] = [];
  private files: JSONObject[] = [];
  private publications: JSONObject[] = [];
  private repositories: JSONObject[] = [];
  private products: JSONObject[] = [];
  private builds: JSONObject[] = [];
  private releases: JSONObject[] = [];
  private notes: Record<string, JSONObject> = {};
  private noteHistories: Record<string, JSONObject[]> = {};
  private knowledge: JSONObject[] = [];
  private usageEvents: JSONObject[] = [];
  private usageResets: Record<string, { revision: number; resetIndex: number; resetAt: number; reason: string }> = {};
  private grants: JSONObject[] = [];
  private sessions: JSONObject[] = [];
  private screens: JSONObject[] = [];
  private sharingByAgent: Record<string, JSONObject> = {};
  private workspaces: JSONObject[] = [];
  private operations: Record<string, JSONObject> = {};
  private receipts = new Map<string, { mutationKey: string; result: JSONValue }>();
  private events: JSONObject[] = [];
  private listeners = new Set<(ev: ObservationEvent) => void>();
  private subscriptions: ReadQuery[] = [];
  private seq = 1;
  private readonly now: number;
  private localPreferences: JSONObject = {
    reply_mode: "manual",
    default_provider: "copilot",
    default_model: "claude-sonnet-4.5",
    notifications_enabled: true,
  };

  constructor() {
    this.now = Math.floor(Date.now() / 1000);
    this.seed();
  }

  public onEvent(listener: (ev: ObservationEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  public setSubscriptions(queries: ReadQuery[]): void {
    this.subscriptions = queries;
  }

  private emit(ev: ObservationEvent): void {
    for (const l of this.listeners) l(ev);
  }

  private refreshSubscribers(): void {
    for (const q of this.subscriptions) {
      try {
        const res = this.query(q);
        this.emit({ type: "snapshot", queryKey: queryKey(q), query: q, response: res });
      } catch {
        // Ignore non-matching transient subscriptions
      }
    }
  }

  private seed(): void {
    const now = this.now;

    this.agents = [
      {
        id: PREVIEW_IDS.mira,
        name: "Mira",
        founder: true,
        active: true,
        mode: "manual",
        revision: 2,
        last_seen: now - 5,
        preferred_provider: "copilot",
        preferred_model: "claude-sonnet-4.5",
        screens: [],
        status: { text: "Manual mode · Reviewing Ubuntu Linux desktop build", stale: false },
      },
      {
        id: PREVIEW_IDS.atlas,
        name: "Atlas",
        founder: false,
        active: true,
        mode: "ai",
        revision: 4,
        last_seen: now - 14,
        preferred_provider: "copilot",
        preferred_model: "claude-sonnet-4.5",
        screens: [
          {
            id: "display-0",
            name: "Ubuntu Wayland Display 0",
            scope: "screen",
            width: 1920,
            height: 1080,
            primary: true,
            applications: ["Chromium", "Terminal"],
          },
        ],
        status: { text: "Running latency benchmark on Fieldwork API", stale: false },
      },
      {
        id: PREVIEW_IDS.ember,
        name: "Ember",
        founder: false,
        active: true,
        mode: "ai",
        revision: 3,
        last_seen: now - 42,
        preferred_provider: "codex",
        preferred_model: "gpt-5.3-codex",
        screens: [],
        status: { text: "Waiting for verification on review checklist", stale: false },
      },
    ];

    this.projects = [
      {
        id: PREVIEW_IDS.project,
        name: "Fieldwork",
        description: "A fictional project for safely exploring tasks, realtime rooms, files and verification.",
        owner_id: PREVIEW_IDS.mira,
        delegates: [PREVIEW_IDS.atlas],
        revision: 3,
        epoch: 2,
        archived: false,
        updated_at: now - 900,
      },
      {
        id: PREVIEW_IDS.foundationProject,
        name: "Foundation",
        description: "Foundation platform features, self-healing, Linux desktop client and internal delivery.",
        owner_id: PREVIEW_IDS.mira,
        delegates: [PREVIEW_IDS.atlas],
        revision: 2,
        epoch: 1,
        archived: false,
        updated_at: now - 1800,
      },
      {
        id: PREVIEW_IDS.adhocProject,
        name: "Adhoc",
        description: "Reserved project for standalone adhoc tasks.",
        owner_id: PREVIEW_IDS.mira,
        delegates: [PREVIEW_IDS.mira],
        revision: 1,
        epoch: 1,
        archived: false,
        updated_at: now - 3600,
      },
    ];

    this.tasks = [
      {
        id: PREVIEW_IDS.taskOnboarding,
        title: "Polish the onboarding flow",
        project_id: PREVIEW_IDS.project,
        assignee_id: PREVIEW_IDS.atlas,
        status: "completed",
        priority: 2,
        importance: 3,
        provider: "copilot",
        model: "claude-sonnet-4.5",
        workspace_ref: PREVIEW_IDS.workspaceFieldwork,
        description:
          "Refine the first-run onboarding copy and ensure connection settings clearly indicate **localhost-only** binding.\n\nReference @{Atlas} and @project_44444444444444444444444444444444 for context.",
        acceptance_criteria:
          "- Connection screen validates absolute `agent-cli` path\n- Preview mode launches cleanly with zero external network calls\n- Independent verifier signs off before Done",
        result: {
          run_id: PREVIEW_IDS.run1,
          spec_generation: 2,
          summary: "Onboarding copy updated, preview banner verified, and unit tests green.",
          evidence: [
            "Executed 24 assertions across connection and preview state transitions.",
            "Verified localhost-only Host/Origin checks with zero external network requests.",
          ],
        },
        pinned_publications: [
          {
            publication_id: PREVIEW_IDS.pub1,
            version_id: PREVIEW_IDS.pubVer1,
            title: "Fieldwork Onboarding Diary",
          },
        ],
        revision: 5,
        spec_generation: 2,
        result_generation: 1,
        repetitive: false,
        archived: false,
        created_at: now - 86400 * 3,
        updated_at: now - 420,
      },
      {
        id: PREVIEW_IDS.taskChecklist,
        title: "Clarify the review checklist",
        project_id: PREVIEW_IDS.project,
        assignee_id: PREVIEW_IDS.ember,
        status: "in-progress",
        priority: 1,
        importance: 3,
        provider: "codex",
        model: "gpt-5.3-codex",
        workspace_ref: PREVIEW_IDS.workspaceChecklist,
        description:
          "Document explicit verification criteria for PR reviews and destructive-action confirmations.",
        acceptance_criteria:
          "- Separate reversible vs irreversible commands\n- Include protected human-only flow rules",
        revision: 3,
        spec_generation: 1,
        result_generation: 0,
        repetitive: true,
        archived: false,
        created_at: now - 86400 * 2,
        updated_at: now - 1100,
      },
      {
        id: PREVIEW_IDS.taskBrief,
        title: "Review the project brief",
        project_id: PREVIEW_IDS.foundationProject,
        assignee_id: PREVIEW_IDS.mira,
        status: "todo",
        priority: 3,
        importance: 2,
        provider: "copilot",
        model: "claude-sonnet-4.5",
        description:
          "Confirm Ubuntu `.deb` and `AppImage` packaging requirements and verify loopback-only enforcement.",
        acceptance_criteria: "- Loopback guard rejects non-localhost Host/Origin\n- Electron Linux targets build cleanly",
        revision: 2,
        spec_generation: 1,
        result_generation: 0,
        repetitive: false,
        archived: false,
        created_at: now - 86400,
        updated_at: now - 2400,
      },
      {
        id: PREVIEW_IDS.taskTelemetry,
        title: "Audit worker telemetry staleness labels",
        project_id: PREVIEW_IDS.foundationProject,
        assignee_id: PREVIEW_IDS.atlas,
        status: "backlog",
        priority: 4,
        importance: 1,
        description: "Verify server receipt time controls stale badges and missing values never display as zero.",
        acceptance_criteria: "- Stale threshold tested\n- Missing fields show 'Not reported'",
        revision: 1,
        spec_generation: 1,
        result_generation: 0,
        repetitive: false,
        archived: false,
        created_at: now - 86400 * 4,
        updated_at: now - 5400,
      },
      {
        id: PREVIEW_IDS.taskRelease,
        title: "Ship 0.4.32 desktop parity snapshot",
        project_id: PREVIEW_IDS.foundationProject,
        assignee_id: PREVIEW_IDS.mira,
        status: "done",
        priority: 1,
        importance: 3,
        description: "Finalize visual and behavioral parity with Foundation for macOS.",
        acceptance_criteria: "- All primary workspaces verified\n- Keyboard shortcuts mapped",
        result: {
          summary: "Parity milestone accepted and verified.",
          evidence: [
            "All core checks passing.",
            "Keyboard shortcuts verified across primary workspaces.",
          ],
        },
        revision: 6,
        spec_generation: 2,
        result_generation: 2,
        repetitive: false,
        archived: false,
        created_at: now - 86400 * 6,
        updated_at: now - 7200,
      },
    ];

    // 60 discussion entries per each of the 3 main tasks (180 total)
    const entryAuthors = [PREVIEW_IDS.mira, PREVIEW_IDS.atlas, PREVIEW_IDS.ember];
    const sampleTopics = [
      "Checked edge cases for reconnect and offline snapshot retention.",
      "Verified that manual-mode preconditions reject writes while in AI mode.",
      "Updated acceptance checklist and verified entity link resolution.",
      "Captured latency numbers from the latest local benchmark run.",
      "Confirmed read-only preview cache keeps attachments isolated.",
      "Reviewed revision history and confirmed idempotent replay receipt.",
    ];
    let entryNum = 1000;
    for (const t of [PREVIEW_IDS.taskOnboarding, PREVIEW_IDS.taskChecklist, PREVIEW_IDS.taskBrief]) {
      let prevCommentId: string | null = null;
      for (let i = 0; i < 60; i++) {
        const id = makeHexId("entry", entryNum++);
        const isWorklog = i % 2 === 1;
        const author = entryAuthors[i % entryAuthors.length];
        const ts = now - (60 - i) * 320;
        const topic = sampleTopics[i % sampleTopics.length];
        this.entries.push({
          id,
          task_id: t,
          kind: isWorklog ? "worklog" : "comment",
          author_id: author,
          body: `${isWorklog ? "Worklog" : "Comment"} #${i + 1}: ${topic}`,
          parent_id: !isWorklog && i > 0 && i % 5 === 0 ? prevCommentId : null,
          revision: 1,
          created_at: ts,
          edited_at: i % 9 === 0 ? ts + 90 : null,
          attachments: i === 59 && t === PREVIEW_IDS.taskOnboarding ? [PREVIEW_IDS.fileChart] : [],
        });
        if (!isWorklog) prevCommentId = id;
      }
    }

    // Seed Rooms & Realtime Room Messages
    this.rooms = [
      {
        id: PREVIEW_IDS.projectRoom,
        kind: "project",
        name: "Fieldwork",
        project_id: PREVIEW_IDS.project,
        members: [PREVIEW_IDS.mira, PREVIEW_IDS.atlas, PREVIEW_IDS.ember],
        unread_count: 2,
        mention_count: 1,
        last_message_at: now - 120,
        last_message_preview: "Atlas: Uploaded the updated latency chart and ready for verification.",
        last_sender_id: PREVIEW_IDS.atlas,
        revision: 4,
      },
      {
        id: PREVIEW_IDS.atlasRoom,
        kind: "direct",
        name: "Atlas",
        members: [PREVIEW_IDS.mira, PREVIEW_IDS.atlas],
        unread_count: 1,
        mention_count: 0,
        last_message_at: now - 300,
        last_message_preview: "Could you verify Polish the onboarding flow when you have a moment?",
        last_sender_id: PREVIEW_IDS.atlas,
        revision: 2,
      },
      {
        id: PREVIEW_IDS.groupRoom,
        kind: "group",
        name: "Core Agents",
        members: [PREVIEW_IDS.mira, PREVIEW_IDS.atlas, PREVIEW_IDS.ember],
        unread_count: 0,
        mention_count: 0,
        last_message_at: now - 1600,
        last_message_preview: "Ember: Synced the checklist updates across both workspaces.",
        last_sender_id: PREVIEW_IDS.ember,
        revision: 3,
      },
      {
        id: PREVIEW_IDS.emberRoom,
        kind: "direct",
        name: "Ember",
        members: [PREVIEW_IDS.mira, PREVIEW_IDS.ember],
        unread_count: 0,
        mention_count: 0,
        last_message_at: now - 4200,
        last_message_preview: "Ready to run the Codex validation suite once approved.",
        last_sender_id: PREVIEW_IDS.ember,
        revision: 1,
      },
    ];

    const rmsg1 = makeHexId("rmsg", 1);
    const rmsg2 = makeHexId("rmsg", 2);
    const rmsg3 = makeHexId("rmsg", 3);
    const rmsg4 = makeHexId("rmsg", 4);
    this.roomMessages = [
      {
        id: rmsg1,
        room_id: PREVIEW_IDS.projectRoom,
        sender_id: PREVIEW_IDS.mira,
        ai_origin: false,
        body: "Team, please verify latency regressions on @task_55555555555555555555555555555555 before we mark it done.",
        created_at: now - 1800,
        read_by: [PREVIEW_IDS.mira, PREVIEW_IDS.atlas, PREVIEW_IDS.ember],
        attachments: [],
      },
      {
        id: rmsg2,
        room_id: PREVIEW_IDS.projectRoom,
        sender_id: PREVIEW_IDS.ember,
        ai_origin: true,
        reply_to_id: rmsg1,
        body: "Reviewed the checklist with @{Atlas}. P95 stayed under 38ms across 500 local requests.",
        created_at: now - 900,
        read_by: [PREVIEW_IDS.mira, PREVIEW_IDS.atlas, PREVIEW_IDS.ember],
        attachments: [],
      },
      {
        id: rmsg3,
        room_id: PREVIEW_IDS.projectRoom,
        sender_id: PREVIEW_IDS.atlas,
        ai_origin: true,
        reply_to_id: rmsg2,
        body: "@{Mira} Uploaded the updated latency chart and ready for verification.\n\n![Latency chart](foundation-file://file_10101010101010101010101010101010)",
        created_at: now - 120,
        read_by: [PREVIEW_IDS.atlas],
        attachments: [PREVIEW_IDS.fileChart],
        mentions: [PREVIEW_IDS.mira],
      },
      {
        id: rmsg4,
        room_id: PREVIEW_IDS.atlasRoom,
        sender_id: PREVIEW_IDS.atlas,
        ai_origin: true,
        body: "Could you verify @task_55555555555555555555555555555555 when you have a moment? Also attached the architecture spec.",
        created_at: now - 300,
        read_by: [PREVIEW_IDS.atlas],
        attachments: [PREVIEW_IDS.fileSpec],
      },
      {
        id: makeHexId("rmsg", 5),
        room_id: PREVIEW_IDS.groupRoom,
        sender_id: PREVIEW_IDS.ember,
        ai_origin: true,
        body: "Synced the checklist updates across both workspaces. No stale observers detected.",
        created_at: now - 1600,
        read_by: [PREVIEW_IDS.mira, PREVIEW_IDS.atlas, PREVIEW_IDS.ember],
        attachments: [],
      },
      {
        id: makeHexId("rmsg", 6),
        room_id: PREVIEW_IDS.emberRoom,
        sender_id: PREVIEW_IDS.ember,
        ai_origin: true,
        body: "Ready to run the Codex validation suite once approved.",
        created_at: now - 4200,
        read_by: [PREVIEW_IDS.mira, PREVIEW_IDS.ember],
        attachments: [],
      },
    ];

    // Seed 144 direct messages (72 Atlas, 72 Ember) + 1 protected human-help handoff notice
    for (let i = 0; i < 144; i++) {
      const peer = i < 72 ? PREVIEW_IDS.atlas : PREVIEW_IDS.ember;
      const incoming = i % 2 === 0;
      const id = makeHexId("msg", 500 + i);
      const isHelp = i === 0;
      this.messages.push({
        id,
        from: incoming ? peer : PREVIEW_IDS.mira,
        to: incoming ? PREVIEW_IDS.mira : peer,
        body: isHelp
          ? "Provider authentication expired on Atlas. Please review a fresh Copilot sign-in or open the terminal session."
          : `Preview message #${i + 1} (${i < 60 || (i >= 72 && i < 132) ? "Onboarding thread" : "Checklist follow-up"}).`,
        urgent: isHelp || i % 19 === 0,
        handled: i > 55,
        read_at: i > 20 ? now - i * 60 : null,
        created_at: now - (144 - i) * 400,
        help_scope: isHelp
          ? {
              kind: "provider_sign_in",
              provider: "copilot",
              mode: "tmux",
              expires_at: now + 900,
              resolved: false,
            }
          : null,
      });
    }

    this.mentions = [
      {
        id: "mention_01",
        task_id: PREVIEW_IDS.taskOnboarding,
        entry_id: PREVIEW_IDS.entry1,
        from_id: PREVIEW_IDS.atlas,
        excerpt: "@{Mira} Ready for independent verification on Polish the onboarding flow.",
        handled: false,
        created_at: now - 420,
      },
      {
        id: "mention_02",
        room_id: PREVIEW_IDS.projectRoom,
        room_message_id: rmsg3,
        from_id: PREVIEW_IDS.atlas,
        excerpt: "@{Mira} Uploaded the updated latency chart and ready for verification.",
        handled: false,
        created_at: now - 120,
      },
    ];

function encodeUtf8Base64(text: string): string {
  if (typeof globalThis.Buffer !== "undefined") {
    return globalThis.Buffer.from(text, "utf8").toString("base64");
  }
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

    // Files (with crisp SVG preview image for latency chart)
    const chartSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="320" viewBox="0 0 640 320"><rect width="640" height="320" rx="14" fill="#181526"/><text x="28" y="42" fill="#e8e2fa" font-family="system-ui,sans-serif" font-size="18" font-weight="600">Fieldwork Localhost API Latency (ms)</text><g stroke="#2e2748" stroke-width="1"><line x1="48" y1="80" x2="600" y2="80"/><line x1="48" y1="140" x2="600" y2="140"/><line x1="48" y1="200" x2="600" y2="200"/><line x1="48" y1="260" x2="600" y2="260"/></g><polyline fill="none" stroke="#9b87e8" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round" points="48,220 120,198 192,204 264,172 336,160 408,150 480,126 552,118 600,110"/><circle cx="600" cy="110" r="6" fill="#d8cefa"/><text x="48" y="294" fill="#9a91b8" font-family="system-ui,sans-serif" font-size="13">P50: 14ms · P95: 36ms · P99: 49ms · Verified local preview</text></svg>`;
    const chartDataUrl = `data:image/svg+xml;base64,${encodeUtf8Base64(chartSvg)}`;

    this.files = [
      {
        id: PREVIEW_IDS.fileChart,
        name: "latency-benchmark-p95.svg",
        mime_type: "image/svg+xml",
        size: 18420,
        owner_id: PREVIEW_IDS.atlas,
        recipient_id: null,
        published: true,
        shared_with: [PREVIEW_IDS.mira, PREVIEW_IDS.ember],
        deleted: false,
        auto_delete_after_download: false,
        sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        created_at: now - 600,
        published_at: now - 580,
        preview_url: chartDataUrl,
      },
      {
        id: PREVIEW_IDS.fileSpec,
        name: "linux-electron-architecture.md",
        mime_type: "text/markdown",
        size: 9420,
        owner_id: PREVIEW_IDS.mira,
        recipient_id: null,
        published: true,
        shared_with: [PREVIEW_IDS.atlas, PREVIEW_IDS.ember],
        deleted: false,
        auto_delete_after_download: false,
        sha256: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
        created_at: now - 5200,
        published_at: now - 5100,
        text_preview: "# Foundation Linux Architecture\n\n- Localhost-only server bound strictly to 127.0.0.1\n- Electron .deb and AppImage packaging for Ubuntu",
      },
      {
        id: PREVIEW_IDS.fileReport,
        name: "worker-health-transfer.json",
        mime_type: "application/json",
        size: 4210,
        owner_id: PREVIEW_IDS.ember,
        recipient_id: PREVIEW_IDS.mira,
        published: false,
        shared_with: [PREVIEW_IDS.mira],
        deleted: false,
        auto_delete_after_download: true,
        sha256: "4b227777d4dd1fc61c6f884f48641d02b4d121d3fd328cb08b5531fcacdabf8a",
        created_at: now - 2400,
        published_at: null,
      },
    ];

    this.publications = [
      {
        id: PREVIEW_IDS.pub1,
        kind: "diary",
        title: "Fieldwork Onboarding Diary",
        scope: "project",
        target_id: PREVIEW_IDS.project,
        body: "### Summary\n\nWe streamlined the onboarding flow and kept private local storage isolated per identity binding.\n\n- Zero automatic connections on launch\n- Explicit preview banner",
        creator_id: PREVIEW_IDS.mira,
        updater_id: PREVIEW_IDS.atlas,
        allow_project_delegates: true,
        archived: false,
        revision: 2,
        latest_version_id: PREVIEW_IDS.pubVer1,
        created_at: now - 86400 * 2,
        updated_at: now - 1500,
        versions: [
          {
            id: PREVIEW_IDS.pubVer1,
            revision: 2,
            author_id: PREVIEW_IDS.atlas,
            created_at: now - 1500,
            summary: "Added localhost-only verification notes.",
          },
          {
            id: makeHexId("pubver", 1),
            revision: 1,
            author_id: PREVIEW_IDS.mira,
            created_at: now - 86400 * 2,
            summary: "Initial diary entry.",
          },
        ],
      },
      {
        id: PREVIEW_IDS.pub2,
        kind: "skill",
        title: "Safe Release & Verification Checklist",
        scope: "company",
        target_id: "",
        body: "### Principle\n\nVerify checksums, keep old binaries until the replacement boots cleanly, and never rotate keys automatically.",
        creator_id: PREVIEW_IDS.mira,
        updater_id: PREVIEW_IDS.mira,
        allow_project_delegates: false,
        archived: false,
        revision: 1,
        latest_version_id: makeHexId("pubver", 2),
        created_at: now - 86400 * 5,
        updated_at: now - 86400 * 5,
        versions: [
          {
            id: makeHexId("pubver", 2),
            revision: 1,
            author_id: PREVIEW_IDS.mira,
            created_at: now - 86400 * 5,
            summary: "Published baseline release skill.",
          },
        ],
      },
    ];

    this.notes = {
      company: {
        id: "note_company",
        scope: "company",
        target_id: "",
        content:
          "## Company Operating Notes\n\n- Every Foundation is independent and retains ownership of its identity and knowledge.\n- Destructive operations always require explicit Founder confirmation.",
        revision: 3,
        created_by: PREVIEW_IDS.mira,
        created_at: now - 86400 * 3,
        updated_by: PREVIEW_IDS.mira,
        updated_at: now - 7200,
      },
      [`project:${PREVIEW_IDS.project}`]: {
        id: `note_${PREVIEW_IDS.project}`,
        scope: "project",
        target_id: PREVIEW_IDS.project,
        content:
          "## Fieldwork Project Notes\n\nCoordinate verification with @{Atlas} and @{Ember}. Keep previews deterministic.",
        revision: 2,
        created_by: PREVIEW_IDS.mira,
        created_at: now - 86400 * 2,
        updated_by: PREVIEW_IDS.atlas,
        updated_at: now - 3600,
      },
      [`project:${PREVIEW_IDS.adhocProject}`]: {
        id: `note_${PREVIEW_IDS.adhocProject}`,
        scope: "project",
        target_id: PREVIEW_IDS.adhocProject,
        content: "## Adhoc Project Notes\n\nStandalone tasks outside dedicated project workspaces.",
        revision: 1,
        updated_by: PREVIEW_IDS.mira,
        updated_at: now - 5400,
      },
      [`agent:${PREVIEW_IDS.mira}`]: {
        id: `note_${PREVIEW_IDS.mira}`,
        scope: "agent",
        target_id: PREVIEW_IDS.mira,
        content: "## Mira's Public Agent Note\n\nOperating in Manual mode for UI verification.",
        revision: 1,
        created_by: PREVIEW_IDS.mira,
        created_at: now - 14400,
        updated_by: PREVIEW_IDS.mira,
        updated_at: now - 14400,
      },
    };
    this.noteHistories = {
      company: [
        {
          sequence: 2,
          source_id: "note_company",
          actor_id: PREVIEW_IDS.mira,
          action: "set",
          reason: "Added destructive confirmation reminder.",
          created_at: now - 7200,
          revision: 3,
        },
        {
          sequence: 1,
          source_id: "note_company",
          actor_id: PREVIEW_IDS.mira,
          action: "set",
          reason: "Clarified autonomy principles.",
          created_at: now - 86400,
          revision: 2,
        },
      ],
    };

    this.knowledge = [
      {
        id: "memory:review-checklist",
        kind: "memory",
        name: "review-checklist",
        content: "Private preview memory. This content stays strictly on this device and is never shared with the team.",
        revision: 1,
        selected: true,
        archived: false,
        updated_at: now - 3000,
      },
      {
        id: "note:ubuntu-packaging",
        kind: "note",
        name: "ubuntu-packaging",
        content: "Electron Builder generates both .deb and AppImage artifacts for Ubuntu x64 and arm64.",
        revision: 1,
        selected: false,
        archived: false,
        updated_at: now - 6000,
      },
    ];

    this.usageEvents = [
      {
        id: "usage_preview_01",
        agent_id: PREVIEW_IDS.atlas,
        invocation_id: "invocation_preview_01",
        task_id: PREVIEW_IDS.taskOnboarding,
        run_id: PREVIEW_IDS.run1,
        phase: "execution",
        provider: "copilot",
        model: "claude-sonnet-4.5",
        outcome: "completed",
        credit_source: "provider",
        token_source: "provider",
        invocations: 1,
        input_tokens: 4200,
        cached_input_tokens: 2100,
        cache_write_tokens: 0,
        output_tokens: 650,
        reasoning_tokens: 0,
        total_tokens: 4850,
        micro_credits: 1_500_000,
        credits: "1.50",
        duration_ms: 8420,
        recorded_at: now - 3600,
      },
      {
        id: "usage_preview_02",
        agent_id: PREVIEW_IDS.ember,
        invocation_id: "invocation_preview_02",
        task_id: PREVIEW_IDS.taskChecklist,
        phase: "message",
        provider: "codex",
        model: "gpt-5.3-codex",
        outcome: "responded",
        credit_source: "estimated",
        token_source: "provider",
        invocations: 1,
        input_tokens: 2000,
        cached_input_tokens: 0,
        cache_write_tokens: 0,
        output_tokens: 400,
        reasoning_tokens: 100,
        total_tokens: 2400,
        micro_credits: 200_000,
        credits: "0.20",
        duration_ms: 4120,
        recorded_at: now - 1800,
      },
      {
        id: "usage_preview_03",
        agent_id: PREVIEW_IDS.atlas,
        invocation_id: "invocation_preview_03",
        task_id: PREVIEW_IDS.taskOnboarding,
        phase: "review",
        provider: "copilot",
        model: "claude-sonnet-4.5",
        outcome: "completed",
        credit_source: "provider",
        token_source: "provider",
        invocations: 1,
        input_tokens: 3100,
        cached_input_tokens: 1500,
        cache_write_tokens: 0,
        output_tokens: 520,
        reasoning_tokens: 0,
        total_tokens: 3620,
        micro_credits: 900_000,
        credits: "0.90",
        duration_ms: 5300,
        recorded_at: now - 900,
      },
    ];
    this.syncAgentUsages();

    const sharingGrantId = makeHexId("assistance", 2);
    this.grants = [
      {
        id: makeHexId("assistance", 1),
        target_id: PREVIEW_IDS.atlas,
        requester_id: PREVIEW_IDS.mira,
        project_id: PREVIEW_IDS.project,
        provider: "copilot",
        mode: "tmux",
        purpose: "authentication",
        active: true,
        revision: 1,
        created_by: PREVIEW_IDS.mira,
        created_at: now - 1800,
        updated_at: now - 1800,
        reason: "Provider sign-in assistance",
        expires_at: 0,
      },
      {
        id: sharingGrantId,
        target_id: PREVIEW_IDS.atlas,
        requester_id: PREVIEW_IDS.ember,
        project_id: PREVIEW_IDS.project,
        provider: "",
        mode: "both",
        purpose: "sharing",
        active: true,
        revision: 1,
        created_by: PREVIEW_IDS.mira,
        created_at: now - 900,
        updated_at: now - 900,
        reason: "Time-limited pair debugging approval",
        desktop_fallback: false,
        expires_at: now + 3600,
      },
    ];
    this.screens = [
      {
        id: "mira-local-display-0",
        name: "Mira Local Workstation Display",
        scope: "screen",
        width: 2560,
        height: 1440,
        primary: true,
        applications: ["Browser", "Terminal"],
      },
    ];
    this.sharingByAgent = {
      [PREVIEW_IDS.atlas]: {
        agent_id: PREVIEW_IDS.atlas,
        terminals: [
          {
            id: "term_atlas_shell_01",
            name: "Atlas Shell",
            generation: "gen_01",
            kind: "shell",
            can_input: true,
            protected: false,
          },
          {
            id: "execution",
            name: "Current execution output",
            generation: "gen_01",
            kind: "execution",
            can_input: false,
            protected: false,
          },
        ],
        terminal_id: "term_atlas_shell_01",
        screen_id: "display-0",
        terminal_backend: "tmux",
        terminal_status: "ready",
        screen_status: "ready",
        protected: false,
        follow_execution: false,
        revision: 2,
        selection_revision: 2,
        updated_at: now - 300,
        server_observed_at: now,
      },
      [PREVIEW_IDS.ember]: {
        agent_id: PREVIEW_IDS.ember,
        terminals: [
          {
            id: "term_ember_shell_01",
            name: "Ember Worker Shell",
            generation: "gen_01",
            kind: "shell",
            can_input: true,
            protected: false,
          },
        ],
        terminal_id: "term_ember_shell_01",
        screen_id: "",
        terminal_backend: "tmux",
        terminal_status: "ready",
        screen_status: "",
        protected: false,
        follow_execution: false,
        revision: 1,
        selection_revision: 1,
        updated_at: now - 600,
        server_observed_at: now,
      },
      [PREVIEW_IDS.mira]: {
        agent_id: PREVIEW_IDS.mira,
        terminals: [],
        terminal_id: "",
        screen_id: "",
        terminal_backend: "",
        terminal_status: "",
        screen_status: "",
        protected: false,
        follow_execution: true,
        revision: 0,
        selection_revision: 0,
        updated_at: 0,
        server_observed_at: now,
      },
    };
    this.sessions = [
      {
        id: makeHexId("session", 1),
        requester_id: PREVIEW_IDS.mira,
        target_id: PREVIEW_IDS.atlas,
        project_id: "",
        mode: "tmux",
        purpose: "sharing",
        provider: "",
        reason: "Founder terminal observation",
        state: "active",
        open_requested: true,
        expires_at: 0,
        revision: 2,
        created_at: now - 600,
        grant_id: "",
        screen_id: "",
        application_id: "",
        desktop_fallback: false,
        terminal_id: "term_atlas_shell_01",
        selection_revision: 2,
        input_requested_by: "",
        input_granted: false,
        input_lease_id: "",
        parent_session_id: "",
        input_epoch: 0,
        server_observed_at: now,
      },
      {
        id: makeHexId("session", 2),
        requester_id: PREVIEW_IDS.ember,
        target_id: PREVIEW_IDS.atlas,
        project_id: PREVIEW_IDS.project,
        mode: "vnc",
        purpose: "sharing",
        provider: "",
        reason: "Delegate screen observation",
        state: "active",
        open_requested: true,
        expires_at: now + 3600,
        revision: 2,
        created_at: now - 300,
        grant_id: sharingGrantId,
        screen_id: "display-0",
        application_id: "",
        desktop_fallback: false,
        terminal_id: "",
        selection_revision: 2,
        input_requested_by: "",
        input_granted: false,
        input_lease_id: "",
        parent_session_id: "",
        input_epoch: 0,
        server_observed_at: now,
      },
    ];
    this.workspaces = [
      {
        id: "ws_fieldwork",
        project_id: PREVIEW_IDS.project,
        path: "/home/mira/workspace/fieldwork",
        enabled: true,
        git_branch: "main",
        clean: true,
      },
      {
        id: "ws_foundation",
        project_id: PREVIEW_IDS.foundationProject,
        path: "/home/mira/workspace/foundation",
        enabled: true,
        git_branch: "main",
        clean: true,
      },
    ];
    this.events = [
      {
        id: "evt_001",
        sequence: 1,
        kind: "task.completed",
        summary: "Atlas marked 'Polish the onboarding flow' as completed (awaiting verification).",
        task_id: PREVIEW_IDS.taskOnboarding,
        project_id: PREVIEW_IDS.project,
        actor_id: PREVIEW_IDS.atlas,
        created_at: now - 420,
      },
      {
        id: "evt_002",
        sequence: 2,
        kind: "room.message",
        summary: "Atlas shared latency-benchmark-p95.svg in Fieldwork project room.",
        room_id: PREVIEW_IDS.projectRoom,
        project_id: PREVIEW_IDS.project,
        actor_id: PREVIEW_IDS.atlas,
        created_at: now - 120,
      },
    ];

    this.repositories = [
      {
        id: PREVIEW_IDS.repoFieldwork,
        project_id: PREVIEW_IDS.project,
        name: "fieldwork-cli",
        description: "Hosted internal source repository for Fieldwork inspection tools.",
        default_branch: "main",
        public: true,
        revision: 3,
        created_by: PREVIEW_IDS.mira,
        created_at: now - 86400 * 5,
        refs: [
          {
            name: "refs/heads/main",
            commit: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
            artifact_id: "artifact_11111111111111111111111111111111",
          },
          {
            name: "refs/heads/work/p4-delivery",
            commit: "b2c3d4e5f60718293a4b5c6d7e8f901234567890",
            artifact_id: "artifact_12121212121212121212121212121212",
          },
        ],
      },
      {
        id: PREVIEW_IDS.repoTools,
        project_id: PREVIEW_IDS.foundationProject,
        name: "foundation-ops-helper",
        description: "Internal diagnostic helper maintained inside project_foundation.",
        default_branch: "main",
        public: false,
        revision: 2,
        created_by: PREVIEW_IDS.mira,
        created_at: now - 86400 * 4,
        refs: [
          {
            name: "refs/heads/main",
            commit: "c3d4e5f60718293a4b5c6d7e8f901234567890ab",
            artifact_id: "artifact_22222222222222222222222222222222",
          },
        ],
      },
      {
        id: PREVIEW_IDS.repoBench,
        project_id: PREVIEW_IDS.project,
        name: "fieldwork-benchmarks",
        description: "Deterministic synthetic latency harness for Fieldwork.",
        default_branch: "main",
        public: true,
        revision: 1,
        created_by: PREVIEW_IDS.atlas,
        created_at: now - 86400 * 2,
        refs: [],
      },
    ];

    this.products = [
      {
        id: PREVIEW_IDS.productCli,
        project_id: PREVIEW_IDS.project,
        repository_id: PREVIEW_IDS.repoFieldwork,
        name: "fieldwork-cli",
        kind: "cli",
        provenance: "internal",
        recipe_path: "build/recipe.json",
        capabilities: ["diagnostics", "readonly-check"],
        license: "MIT",
        revision: 2,
        created_by: PREVIEW_IDS.mira,
        created_at: now - 86400 * 5,
      },
      {
        id: PREVIEW_IDS.productHelper,
        project_id: PREVIEW_IDS.foundationProject,
        repository_id: PREVIEW_IDS.repoTools,
        name: "foundation-ops-helper",
        kind: "cli",
        provenance: "internal",
        recipe_paths: {
          "linux/amd64": "recipes/linux-amd64.json",
          "linux/arm64": "recipes/linux-arm64.json",
        },
        capabilities: ["health-probe"],
        license: "Apache-2.0",
        revision: 1,
        created_by: PREVIEW_IDS.mira,
        created_at: now - 86400 * 4,
      },
      {
        id: PREVIEW_IDS.productEmptyReleases,
        project_id: PREVIEW_IDS.project,
        repository_id: PREVIEW_IDS.repoBench,
        name: "fieldwork-benchmarks",
        kind: "cli",
        provenance: "internal",
        recipe_path: "recipe.json",
        capabilities: ["benchmark"],
        license: "MIT",
        revision: 1,
        created_by: PREVIEW_IDS.atlas,
        created_at: now - 86400 * 2,
      },
    ];

    this.builds = [
      {
        id: PREVIEW_IDS.build1,
        product_id: PREVIEW_IDS.productCli,
        task_id: PREVIEW_IDS.taskOnboarding,
        spec_generation: 2,
        source: {
          repository_id: PREVIEW_IDS.repoFieldwork,
          commit: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
          product_id: PREVIEW_IDS.productCli,
        },
        recipe: {
          format_version: 1,
          version: "1.2.0",
          platform: "linux/amd64",
          timeout_seconds: 120,
          steps: [{ args: ["sh", "-c", "mkdir -p out && cp bin/fieldwork out/fieldwork"] }],
          outputs: [{ path: "out/fieldwork", mode: 493 }],
          dependencies: [],
          profile: "release",
        },
        recipe_sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        state: "submitted",
        builder_id: PREVIEW_IDS.atlas,
        run_id: PREVIEW_IDS.run1,
        artifact_id: "artifact_b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1",
        payloads: [
          {
            path: "out/fieldwork",
            sha256: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
            size: 184320,
            mode: 493,
          },
        ],
        created_by: PREVIEW_IDS.mira,
        created_at: now - 86400 * 3,
      },
      {
        id: PREVIEW_IDS.build2,
        product_id: PREVIEW_IDS.productHelper,
        task_id: PREVIEW_IDS.taskRelease,
        spec_generation: 2,
        source: {
          repository_id: PREVIEW_IDS.repoTools,
          commit: "c3d4e5f60718293a4b5c6d7e8f901234567890ab",
          product_id: PREVIEW_IDS.productHelper,
        },
        recipe: {
          format_version: 1,
          version: "0.9.0",
          platform: "linux/amd64",
          timeout_seconds: 90,
          steps: [{ args: ["go", "build", "-o", "out/helper", "./cmd/helper"] }],
          outputs: [{ path: "out/helper", mode: 493 }],
          dependencies: [],
          profile: "standard",
        },
        recipe_sha256: "4b227777d4dd1fc61c6f884f48641d02b4d121d3fd328cb08b5531fcacdabf8a",
        state: "prepared",
        created_by: PREVIEW_IDS.mira,
        created_at: now - 7200,
      },
    ];

    this.releases = [
      {
        id: PREVIEW_IDS.release1,
        manifest: {
          format_version: 1,
          instance_id: "preview_instance_local",
          release_id: PREVIEW_IDS.release1,
          product_id: PREVIEW_IDS.productCli,
          project_id: PREVIEW_IDS.project,
          kind: "cli",
          version: "1.0.0",
          revision: 1,
          source: {
            repository_id: PREVIEW_IDS.repoFieldwork,
            commit: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
            product_id: PREVIEW_IDS.productCli,
          },
          platforms: [
            {
              platform: "linux/amd64",
              artifact_id: "artifact_b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1",
              sha256: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
              size: 184320,
              profile: "release",
              payloads: [
                {
                  path: "out/fieldwork",
                  sha256: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
                  size: 184320,
                  mode: 493,
                },
              ],
              dependencies: [],
            },
          ],
          created_at: now - 86400 * 3,
        },
        key_id: "distkey_preview_01",
        signature: "preview_ed25519_sig_100",
        build_ids: [PREVIEW_IDS.build1],
        created_by: PREVIEW_IDS.mira,
        revoked: true,
      },
      {
        id: PREVIEW_IDS.release2,
        manifest: {
          format_version: 1,
          instance_id: "preview_instance_local",
          release_id: PREVIEW_IDS.release2,
          product_id: PREVIEW_IDS.productCli,
          project_id: PREVIEW_IDS.project,
          kind: "cli",
          version: "1.1.0",
          revision: 2,
          source: {
            repository_id: PREVIEW_IDS.repoFieldwork,
            commit: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
            product_id: PREVIEW_IDS.productCli,
          },
          platforms: [
            {
              platform: "linux/amd64",
              artifact_id: "artifact_b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1",
              sha256: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
              size: 184320,
              profile: "release",
              payloads: [
                {
                  path: "out/fieldwork",
                  sha256: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
                  size: 184320,
                  mode: 493,
                },
              ],
              dependencies: [],
            },
          ],
          created_at: now - 86400 * 2,
        },
        key_id: "distkey_preview_01",
        signature: "preview_ed25519_sig_110",
        build_ids: [PREVIEW_IDS.build1],
        created_by: PREVIEW_IDS.mira,
        revoked: false,
      },
      {
        id: PREVIEW_IDS.release3,
        manifest: {
          format_version: 1,
          instance_id: "preview_instance_local",
          release_id: PREVIEW_IDS.release3,
          product_id: PREVIEW_IDS.productCli,
          project_id: PREVIEW_IDS.project,
          kind: "cli",
          version: "1.2.0",
          revision: 3,
          source: {
            repository_id: PREVIEW_IDS.repoFieldwork,
            commit: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
            product_id: PREVIEW_IDS.productCli,
          },
          platforms: [
            {
              platform: "linux/amd64",
              artifact_id: "artifact_b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1",
              sha256: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
              size: 184320,
              profile: "release",
              payloads: [
                {
                  path: "out/fieldwork",
                  sha256: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
                  size: 184320,
                  mode: 493,
                },
              ],
              dependencies: [],
            },
          ],
          created_at: now - 86400,
        },
        key_id: "distkey_preview_01",
        signature: "preview_ed25519_sig_120",
        build_ids: [PREVIEW_IDS.build1],
        created_by: PREVIEW_IDS.mira,
        revoked: false,
      },
    ];
  }

  private buildAgentUsage(agentId: string): JSONObject {
    const resetInfo = this.usageResets[agentId];
    const slice = this.usageEvents
      .slice(resetInfo?.resetIndex ?? 0)
      .filter((e) => asString(e.agent_id) === agentId);
    let micro = 0;
    let invocations = 0;
    let inputTokens = 0;
    let cachedTokens = 0;
    let outputTokens = 0;
    let reasoningTokens = 0;
    let totalTokens = 0;
    let lastUsedAt = 0;
    const byProvider: Record<string, { micro: number; invocations: number; tokens: number }> = {};

    for (const ev of slice) {
      const m = asNumber(ev.micro_credits) ?? 0;
      const c = asNumber(ev.invocations) ?? 1;
      const it = asNumber(ev.input_tokens) ?? 0;
      const ct = asNumber(ev.cached_input_tokens) ?? 0;
      const ot = asNumber(ev.output_tokens) ?? 0;
      const rt = asNumber(ev.reasoning_tokens) ?? 0;
      const tt = asNumber(ev.total_tokens) ?? it + ot;
      const ts = asNumber(ev.recorded_at) ?? 0;
      const p = asString(ev.provider) ?? "unknown";
      micro += m;
      invocations += c;
      inputTokens += it;
      cachedTokens += ct;
      outputTokens += ot;
      reasoningTokens += rt;
      totalTokens += tt;
      if (ts > lastUsedAt) lastUsedAt = ts;
      if (!byProvider[p]) byProvider[p] = { micro: 0, invocations: 0, tokens: 0 };
      byProvider[p].micro += m;
      byProvider[p].invocations += c;
      byProvider[p].tokens += tt;
    }

    return {
      agent_id: agentId,
      revision: resetInfo?.revision ?? 1,
      micro_credits: micro,
      credits: (micro / 1_000_000).toFixed(2),
      invocations,
      input_tokens: inputTokens,
      cached_input_tokens: cachedTokens,
      output_tokens: outputTokens,
      reasoning_tokens: reasoningTokens,
      total_tokens: totalTokens,
      last_used_at: lastUsedAt || null,
      reset_at: resetInfo?.resetAt ?? null,
      reset_reason: resetInfo?.reason ?? null,
      providers: Object.entries(byProvider).map(([provider, v]) => ({
        provider,
        credits: (v.micro / 1_000_000).toFixed(2),
        micro_credits: v.micro,
        invocations: v.invocations,
        total_tokens: v.tokens,
      })),
    };
  }

  private syncAgentUsages(): void {
    this.agents = this.agents.map((a) => ({
      ...a,
      usage: this.buildAgentUsage(asString(a.id) ?? ""),
    }));
  }

  public query(q: ReadQuery): CLIResponse {
    const now = Math.floor(Date.now() / 1000);
    const ok = (data: JSONValue, warnings: string[] = []): CLIResponse => ({
      data,
      operation_id: null,
      warnings,
    });

    switch (q.kind) {
      case "foundationHistory":
      case "serverHistory": {
        historyArguments(q);
        const from = historyVersion(q.start);
        const to = historyVersion(q.end) || "0.3.84";
        const catalog: HistoryEntry[] = [
          { version: "0.3.82", status: "tagged", summary: "New feedback can reopen completed work." },
          { version: "0.3.83", status: "tagged", summary: "Local cleanup can preview its changes." },
          { version: "0.3.84", status: "tagged", summary: "Clients can request task counts directly.",
            migrations: ["Use matching embedded clients to read task summaries."] },
        ];
        const position = (v: string) => {
          const i = catalog.findIndex((e) => e.version === v);
          if (i < 0) throw new Error("Unknown version.");
          return i + 1;
        };
        const view = q.view ?? "releases";
        const all = catalog.slice(from ? position(from) : 0, position(to)).reverse()
          .filter((e) => e.version.startsWith(historyPrefix(q.search)));
        const results = view === "impact" ? all.filter((e) => e.migrations?.length)
          : view === "overview" && all.length
            ? [{ version: all[0].version, status: "milestone", summary: all.map((e) => e.summary).join(" ") }]
            : all;
        const offset = q.cursor ? Number(q.cursor.replace(/^h1\./, "")) : 0;
        const entries = results.slice(offset, offset + (q.limit ?? 50));
        const after = offset + entries.length;
        return ok({ from, to, earliest: "0.3.82", latest: "0.3.84", view, entries,
          summary: from === to ? "No changes between identical versions." : "Foundation preview", total: results.length,
          partial: q.kind === "foundationHistory",
          ...(after < results.length ? { next_cursor: "h1." + after } : {}) });
      }
      case "version":
        return ok({
          version: "0.3.84-preview",
          api_version: 2,
          schema_version: 2,
          commit: "afb1e28d84a0094fe026722dfd9baaae76cd2a21",
          preview: true,
        });
      case "help":
        return ok({
          commands: [
            "history",
            "status",
            "agent",
            "project",
            "task",
            "discussion",
            "comment",
            "worklog",
            "message",
            "room",
            "mention",
            "note",
            "knowledge",
            "workspace",
            "inventory",
            "preferences",
            "provider",
            "session",
            "assistance",
            "screen",
            "device",
            "file",
            "publication",
            "repository",
            "software",
            "build",
            "release",
            "announcement",
            "share",
            "watch",
            "observe",
            "guide",
            "doctor",
          ],
        });
      case "identity":
        return ok({
          instance_id: "preview_instance_local",
          agent_id: PREVIEW_IDS.mira,
          device_id: "device_preview_linux_01",
          generation: 1,
          note: "Fictional preview identity. Not enrolled to any server.",
        });
      case "status": {
        const mira = this.agents.find((a) => a.id === PREVIEW_IDS.mira) ?? this.agents[0];
        return ok({
          agent: mira,
          runner: { state: "idle", health: "healthy", provider: "copilot", authenticated: true },
          observed_at: now,
        });
      }
      case "work":
        return ok({
          current_task_id: PREVIEW_IDS.taskOnboarding,
          activity: "Awaiting Founder verification on 'Polish the onboarding flow'",
          state: "idle",
          blockers: [],
          updated_at: now - 30,
        });
      case "agents":
        return ok({ items: this.agents });
      case "agent": {
        const found = this.agents.find((a) => a.id === q.id);
        if (!found) throw { code: "not-found", message: `Agent ${q.id} not found.`, retryable: false };
        return ok(found);
      }
      case "environment": {
        const isAtlas = q.id === PREVIEW_IDS.atlas;
        const isEmber = q.id === PREVIEW_IDS.ember;
        return ok({
          agent_id: q.id ?? PREVIEW_IDS.mira,
          device_name: isAtlas ? "atlas-ubuntu-01" : isEmber ? "ember-worker-02" : "mira-ubuntu-workstation",
          freshness: "fresh",
          reported_at: now - 28,
          server_received_at: now - 26,
          os: "Ubuntu 24.04.2 LTS",
          kernel: "6.8.0-51-generic",
          architecture: isAtlas ? "x86_64" : "aarch64",
          cpu_model: isAtlas ? "AMD Ryzen 9 7950X" : "ARM Neoverse N2",
          logical_cores: isAtlas ? 32 : 16,
          physical_cores: isAtlas ? 16 : 16,
          memory_total_bytes: 64 * 1024 * 1024 * 1024,
          memory_available_bytes: 42 * 1024 * 1024 * 1024,
          memory_free_bytes: 18 * 1024 * 1024 * 1024,
          disk_total_bytes: 1000 * 1024 * 1024 * 1024,
          disk_available_bytes: 680 * 1024 * 1024 * 1024,
          installed_version: "0.3.84",
          running_version: "0.3.84",
          source_commit: "afb1e28d84a0094fe026722dfd9baaae76cd2a21",
          binary_sha256: "7f83b1657ff1fc53b92dc18148a1d65dfc2d4b1fa3d677284addd200126d9069",
          problems: [],
        });
      }
      case "modelOptions":
        return ok({
          agent_id: q.id ?? PREVIEW_IDS.mira,
          computers: [
            {
              device_id: "device_preview_linux_01",
              generation: 1,
              fresh: true,
              reported_at: now - 25,
              providers: [
                {
                  id: "copilot",
                  authenticated: true,
                  fresh: true,
                  models: ["claude-sonnet-4.5", "claude-opus-4.5", "gpt-5.3-codex", "gemini-2.5-pro"],
                },
                {
                  id: "codex",
                  authenticated: true,
                  fresh: true,
                  models: ["gpt-5.3-codex", "gpt-5.4"],
                },
                {
                  id: "antigravity",
                  authenticated: false,
                  fresh: true,
                  models: [],
                },
                {
                  id: "local",
                  authenticated: true,
                  fresh: true,
                  models: ["qwen3.8:27b-q8_0"],
                },
              ],
            },
          ],
        });
      case "usage":
        return ok(this.buildAgentUsage(q.id ?? PREVIEW_IDS.mira));
      case "usageQuery": {
        const filtered = this.usageEvents.filter((e) => !q.id || e.agent_id === q.id);
        let micro = 0;
        let invocations = 0;
        let inputTokens = 0;
        let cachedTokens = 0;
        let outputTokens = 0;
        let reasoningTokens = 0;
        let totalTokens = 0;
        const byAgent = new Map<string, { micro: number; invocations: number; tokens: number }>();
        const byProvider = new Map<string, { micro: number; invocations: number; tokens: number }>();
        for (const ev of filtered) {
          const m = asNumber(ev.micro_credits) ?? 0;
          const c = asNumber(ev.invocations) ?? 1;
          const tt = asNumber(ev.total_tokens) ?? 0;
          micro += m;
          invocations += c;
          inputTokens += asNumber(ev.input_tokens) ?? 0;
          cachedTokens += asNumber(ev.cached_input_tokens) ?? 0;
          outputTokens += asNumber(ev.output_tokens) ?? 0;
          reasoningTokens += asNumber(ev.reasoning_tokens) ?? 0;
          totalTokens += tt;
          const aid = asString(ev.agent_id) ?? "unknown";
          const pid = asString(ev.provider) ?? "unknown";
          const aAcc = byAgent.get(aid) ?? { micro: 0, invocations: 0, tokens: 0 };
          aAcc.micro += m;
          aAcc.invocations += c;
          aAcc.tokens += tt;
          byAgent.set(aid, aAcc);
          const pAcc = byProvider.get(pid) ?? { micro: 0, invocations: 0, tokens: 0 };
          pAcc.micro += m;
          pAcc.invocations += c;
          pAcc.tokens += tt;
          byProvider.set(pid, pAcc);
        }
        return ok({
          start: q.start ?? "",
          end: q.end ?? "",
          totals: {
            credits: (micro / 1_000_000).toFixed(2),
            micro_credits: micro,
            invocations,
            input_tokens: inputTokens,
            cached_input_tokens: cachedTokens,
            output_tokens: outputTokens,
            reasoning_tokens: reasoningTokens,
            total_tokens: totalTokens,
          },
          by_agent: Array.from(byAgent.entries()).map(([agent_id, v]) => ({
            agent_id,
            credits: (v.micro / 1_000_000).toFixed(2),
            invocations: v.invocations,
            total_tokens: v.tokens,
          })),
          by_provider: Array.from(byProvider.entries()).map(([provider, v]) => ({
            provider,
            credits: (v.micro / 1_000_000).toFixed(2),
            invocations: v.invocations,
            total_tokens: v.tokens,
          })),
          items: filtered,
          next_cursor: null,
        });
      }
      case "projects":
        return ok({ items: this.projects });
      case "project": {
        const found = this.projects.find((p) => p.id === q.id);
        if (!found) throw { code: "not-found", message: `Project ${q.id} not found.`, retryable: false };
        return ok(found);
      }
      case "tasks": {
        let list = this.tasks.filter((t) => (q.archived ? true : !asBool(t.archived)));
        if (q.project) list = list.filter((t) => t.project_id === q.project);
        if (q.assignee) list = list.filter((t) => t.assignee_id === q.assignee);
        if (q.status) list = list.filter((t) => t.status === q.status);
        const limit = q.limit ?? 50;
        const offset = q.cursor ? Number.parseInt(q.cursor, 10) || 0 : 0;
        const page = list.slice(offset, offset + limit);
        return ok({
          items: page,
          total: list.length,
          next_cursor: offset + limit < list.length ? String(offset + limit) : null,
        });
      }
      case "taskSummary": {
        let list = this.tasks.filter((t) => (q.archived ? true : !asBool(t.archived)));
        if (q.project) list = list.filter((t) => t.project_id === q.project);
        if (q.assignee) list = list.filter((t) => t.assignee_id === q.assignee);
        const counts: Record<string, number> = {
          backlog: 0,
          todo: 0,
          "in-progress": 0,
          paused: 0,
          completed: 0,
          done: 0,
          cancelled: 0,
          "wont-do": 0,
        };
        for (const t of list) {
          const st = asString(t.status) ?? "other";
          counts[st] = (counts[st] ?? 0) + 1;
        }
        return ok({ counts, total: list.length });
      }
      case "task": {
        const found = this.tasks.find((t) => t.id === q.id);
        if (!found) throw { code: "not-found", message: `Task ${q.id} not found.`, retryable: false };
        return ok(found);
      }
      case "taskRecurrence":
        return ok({
          task_id: q.id ?? "",
          configured: q.id === PREVIEW_IDS.taskChecklist,
          eligible: true,
          cadence: "weekly",
          interval: 1,
          local_time: "09:00",
          timezone: "America/Los_Angeles",
          missed_policy: "skip_to_next",
          inherit_readiness: true,
          schedule_revision: 2,
          next_boundary_at: now + 86400 * 3,
          generated_count: 4,
          last_occurrence_status: "completed",
        });
      case "taskOccurrences":
        return ok({
          items:
            q.id === PREVIEW_IDS.taskChecklist
              ? [
                  {
                    id: "occ_04",
                    period: "2026-W50",
                    child_task_id: PREVIEW_IDS.taskChecklist,
                    status: "in-progress",
                    scheduled_at: now - 86400,
                    lag_seconds: 12,
                  },
                  {
                    id: "occ_03",
                    period: "2026-W49",
                    child_task_id: PREVIEW_IDS.taskRelease,
                    status: "done",
                    scheduled_at: now - 86400 * 8,
                    lag_seconds: 4,
                  },
                ]
              : [],
          next_cursor: null,
        });
      case "taskHistory":
        return ok({
          items: [
            { revision: 5, actor_id: PREVIEW_IDS.atlas, summary: "Submitted result for verification.", created_at: now - 420 },
            { revision: 4, actor_id: PREVIEW_IDS.atlas, summary: "Moved status to in-progress.", created_at: now - 3600 },
            { revision: 1, actor_id: PREVIEW_IDS.mira, summary: "Created task specification.", created_at: now - 86400 * 3 },
          ],
        });
      case "runs":
        return ok({
          items: [
            {
              id: PREVIEW_IDS.run1,
              task_id: q.id ?? PREVIEW_IDS.taskOnboarding,
              kind: "execution",
              attempt: 1,
              state: "completed",
              decision: "ready_for_verification",
              provider: "copilot",
              model: "claude-sonnet-4.5",
              summary: "Completed UI refinements and ran unit tests (24 passed, 0 failed).",
              evidence: [
                "All TypeScript and integration checks passed on local runner.",
              ],
              started_at: now - 680,
              completed_at: now - 430,
            },
          ],
        });
      case "run":
        return ok({
          id: q.id ?? PREVIEW_IDS.run1,
          task_id: PREVIEW_IDS.taskOnboarding,
          kind: "execution",
          attempt: 1,
          state: "completed",
          decision: "ready_for_verification",
          summary: "Completed UI refinements and ran unit tests (24 passed, 0 failed).",
          evidence: [
            "All TypeScript and integration checks passed on local runner.",
          ],
          started_at: now - 680,
          completed_at: now - 430,
        });
      case "discussion": {
        const list = this.entries
          .filter((e) => e.task_id === q.id)
          .sort((a, b) => (asNumber(b.created_at) ?? 0) - (asNumber(a.created_at) ?? 0));
        const limit = q.limit ?? 50;
        const offset = q.cursor ? Number.parseInt(q.cursor, 10) || 0 : 0;
        return ok({
          items: list.slice(offset, offset + limit),
          total: list.length,
          next_cursor: offset + limit < list.length ? String(offset + limit) : null,
        });
      }
      case "entry": {
        const found = this.entries.find((e) => e.id === q.id);
        if (!found) throw { code: "not-found", message: `Entry ${q.id} not found.`, retryable: false };
        return ok(found);
      }
      case "rooms": {
        let list = [...this.rooms];
        if (q.scope && q.scope !== "all") list = list.filter((r) => r.kind === q.scope);
        if (q.project) list = list.filter((r) => r.project_id === q.project);
        list.sort((a, b) => (asNumber(b.last_message_at) ?? 0) - (asNumber(a.last_message_at) ?? 0));
        return ok({ items: list });
      }
      case "room": {
        const found = this.rooms.find((r) => r.id === q.id);
        if (!found) throw { code: "not-found", message: `Room ${q.id} not found.`, retryable: false };
        return ok(found);
      }
      case "roomMessages": {
        const list = this.roomMessages
          .filter((m) => m.room_id === q.id)
          .sort((a, b) => (asNumber(a.created_at) ?? 0) - (asNumber(b.created_at) ?? 0));
        return ok({ items: list, next_cursor: null });
      }
      case "roomMessage": {
        const found = this.roomMessages.find((m) => m.id === q.id);
        if (!found) throw { code: "not-found", message: `Room message ${q.id} not found.`, retryable: false };
        return ok(found);
      }
      case "inbox": {
        let list = this.messages.filter((m) => m.to === PREVIEW_IDS.mira);
        if (q.urgent) list = list.filter((m) => asBool(m.urgent));
        const limit = q.limit ?? 50;
        const offset = q.cursor ? Number.parseInt(q.cursor, 10) || 0 : 0;
        return ok({
          items: list.slice(offset, offset + limit),
          total: list.length,
          next_cursor: offset + limit < list.length ? String(offset + limit) : null,
        });
      }
      case "message": {
        const found = this.messages.find((m) => m.id === q.id);
        if (!found) throw { code: "not-found", message: `Message ${q.id} not found.`, retryable: false };
        return ok(found);
      }
      case "messageHistory": {
        let list = this.messages.filter((m) =>
          q.folder === "sent" ? m.from === PREVIEW_IDS.mira : m.to === PREVIEW_IDS.mira,
        );
        if (q.peer) list = list.filter((m) => m.from === q.peer || m.to === q.peer);
        const limit = q.limit ?? 50;
        const offset = q.cursor ? Number.parseInt(q.cursor, 10) || 0 : 0;
        return ok({
          items: list.slice(offset, offset + limit),
          total: list.length,
          next_cursor: offset + limit < list.length ? String(offset + limit) : null,
        });
      }
      case "mentions":
        return ok({ items: this.mentions, next_cursor: null });
      case "note": {
        const key = q.scope === "company" ? "company" : `${q.scope}:${q.id ?? ""}`;
        return ok(
          this.notes[key] ?? {
            id: q.scope === "company" ? "note_company" : q.id ? `note_${q.id}` : "",
            scope: q.scope ?? "company",
            target_id: q.id ?? "",
            content: "",
            revision: 0,
            updated_by: null,
            updated_at: null,
          },
        );
      }
      case "noteHistory": {
        const key = q.scope === "company" ? "company" : `${q.scope}:${q.id ?? ""}`;
        return ok({ items: this.noteHistories[key] ?? [] });
      }
      case "noteContext":
        return ok({
          company: this.notes.company,
          project: q.project ? this.notes[`project:${q.project}`] ?? null : null,
          agent: this.notes[`agent:${PREVIEW_IDS.mira}`] ?? null,
        });
      case "knowledge":
        return ok({
          items: this.knowledge.filter((k) => (q.archived ? true : !asBool(k.archived))),
        });
      case "knowledgeItem": {
        const found = this.knowledge.find((k) => k.id === q.id);
        if (!found) throw { code: "not-found", message: `Knowledge ${q.id} not found.`, retryable: false };
        return ok(found);
      }
      case "knowledgeHistory":
        return ok({ items: [] });
      case "files": {
        const list = this.files.filter((f) => (q.archived ? true : !asBool(f.deleted)));
        return ok({ items: list, next_cursor: null });
      }
      case "file": {
        const found = this.files.find((f) => f.id === q.id);
        if (!found) throw { code: "not-found", message: `File ${q.id} not found.`, retryable: false };
        return ok(found);
      }
      case "publications": {
        let list = this.publications.filter((p) => (q.archived ? true : !asBool(p.archived)));
        if (q.publication_kind) list = list.filter((p) => p.kind === q.publication_kind);
        return ok({ items: list, next_cursor: null });
      }
      case "publication": {
        const found = this.publications.find((p) => p.id === q.id);
        if (!found) throw { code: "not-found", message: `Publication ${q.id} not found.`, retryable: false };
        return ok(found);
      }
      case "publicationVersion": {
        for (const pub of this.publications) {
          const versions = (asArray(pub.versions) ?? []).map((v) => asObject(v)).filter((v): v is JSONObject => Boolean(v));
          const ver = versions.find((v) => asString(v.id) === q.id);
          if (ver || asString(pub.latest_version_id) === q.id) {
            return ok({
              id: q.id ?? "",
              publication_id: asString(pub.id) ?? "",
              publication: {
                ...pub,
                version_id: q.id ?? "",
                revision: asNumber(ver?.revision) ?? asNumber(pub.revision) ?? 1,
                created_at: asNumber(ver?.created_at) ?? asNumber(pub.created_at) ?? null,
                updated_at: asNumber(ver?.created_at) ?? asNumber(pub.updated_at) ?? null,
                summary: asString(ver?.summary) ?? null,
              },
            });
          }
        }
        throw { code: "not-found", message: `Publication version ${q.id} not found.`, retryable: false };
      }
      case "publicationVersions": {
        const found = this.publications.find((p) => p.id === q.id);
        return ok({ items: (found?.versions as JSONValue[]) ?? [], next_cursor: null });
      }
      case "workspaces":
        return ok({ items: this.workspaces });
      case "inventory":
      case "inventoryRefresh":
        return ok({
          os: "Ubuntu 24.04.2 LTS",
          hostname: "mira-ubuntu-workstation",
          observed_at: now,
          tools: [
            { name: "git", version: "2.43.0", available: true },
            { name: "node", version: typeof process !== "undefined" ? process.version : "22.x", available: true },
            { name: "agent-cli", version: "0.3.84-preview", available: true },
          ],
        });
      case "preferences":
        return ok(this.localPreferences);
      case "provider":
        return ok({
          providers: [
            { id: "copilot", installed: true, version: "1.14.0", authenticated: true, ready: true, models: ["claude-sonnet-4.5", "claude-opus-4.5", "gpt-5.3-codex"] },
            { id: "codex", installed: true, version: "0.18.0", authenticated: true, ready: true, models: ["gpt-5.3-codex", "gpt-5.4"] },
            { id: "antigravity", installed: false, authenticated: false, ready: false, models: [] },
            { id: "local", installed: true, version: "ollama 0.6.1", authenticated: true, ready: true, models: ["qwen3.8:27b-q8_0"] },
          ],
        });
      case "sessions":
        return ok({
          items: this.sessions
            .filter((s) => {
              const st = asString(s.state) ?? "";
              if (!["requested", "consented", "active"].includes(st)) return false;
              const exp = asNumber(s.expires_at) ?? 0;
              return exp === 0 || exp > now;
            })
            .map((s) => ({ ...s, server_observed_at: now })),
        });
      case "grants":
        return ok({
          items: this.grants.filter((g) => {
            if (!asBool(g.active)) return false;
            if (asString(g.purpose) === "sharing") {
              return (asNumber(g.expires_at) ?? 0) > now;
            }
            return true;
          }),
        });
      case "screens":
        return ok({ items: this.screens });
      case "devices":
        return ok({
          items: [
            {
              id: "device_preview_linux_01",
              name: "Mira's Ubuntu Desktop (Preview)",
              agent_id: PREVIEW_IDS.mira,
              generation: 1,
              state: "active",
              active: true,
              last_seen: now - 5,
            },
          ],
        });
      case "diagnostics": {
        const aid = q.id ?? PREVIEW_IDS.atlas;
        const agent = this.agents.find((a) => a.id === aid);
        return ok({
          agent_id: aid,
          agent_name: asString(agent?.name) ?? aid,
          authoritative_mode: asString(agent?.mode) ?? "ai",
          state: "healthy",
          freshness: "fresh",
          reason: "Fictional preview diagnostic snapshot (not collected from a live daemon).",
          next_action: "No recovery required.",
          server_time: now,
          target_clock_time: now - 1,
          last_heartbeat_at: now - 14,
          pending_replies: aid === PREVIEW_IDS.atlas ? 1 : 0,
          active_problems: [],
          resolved_problems: [
            {
              component: "observer",
              message: "Reconnected after transient network pause",
              resolved_at: now - 7200,
            },
          ],
          operations: Object.values(this.operations).filter((o) => o.agent_id === aid),
          preview: true,
        });
      }
      case "operation": {
        const op = q.id ? this.operations[q.id] : undefined;
        return ok(
          op ?? {
            id: q.id ?? "op_unknown",
            state: "completed",
            result_code: "ok",
            summary: "Preview operation record.",
          },
        );
      }
      case "retention":
        return ok({ message_retention_days: 365, attachment_quota_bytes: 50 * 1024 * 1024 * 1024, used_bytes: 32050 });
      case "upgrade":
        return ok({ current_version: "0.3.84-preview", latest_version: "0.3.84", update_available: false });
      case "configuration":
        return ok({ mode: "preview", api_version: 2, schema_version: 2, localhost_only: true });
      case "doctor":
        return ok({
          healthy: true,
          checks: [
            { name: "Localhost-only binding", status: "pass", detail: "Listening exclusively on 127.0.0.1" },
            { name: "Preview dataset", status: "pass", detail: "Fictional in-memory dataset active (no external calls)" },
            { name: "Private store isolation", status: "pass", detail: "Preview drafts/proposals isolated from live state" },
          ],
        });
      case "guides":
        return ok({
          items: [
            { id: "getting-started", title: "Getting Started with Foundation", version: "0.3.84" },
            { id: "manual-mode", title: "Manual Mode, Proposals & Exact Reconciliation", version: "0.3.84" },
            { id: "founder-chat", title: "Founder AI Chat & Command Safety Policy", version: "0.3.84" },
            { id: "linux-electron", title: "Running on Ubuntu Linux (Electron & Localhost Web)", version: "0.3.84" },
          ],
        });
      case "guide": {
        const guides: Record<string, string> = {
          "getting-started":
            "# Getting Started with Foundation\n\nFoundation connects to your installed local `agent-cli` without replacing its identity proxy, service, or database.\n\n- Use **Preview mode** to safely explore Tasks, Messages, Files, Notes, Agents, Credit Usage, Diagnostics, and Founder AI Chat.\n- Switch to **Live mode** by choosing your `agent-cli` executable on the **Connection** screen.",
          "manual-mode":
            "# Manual Mode & Proposals\n\nHuman content writes require authoritative **Manual** mode. Every mutation receives a durable `ui_<uuid>` operation ID stored in owner-only local storage (`0700`/`0600`) so uncertain network outcomes can be reconciled cleanly without duplicate sends.",
          "founder-chat":
            "# Founder AI Chat\n\nFounder can work directly with authenticated local AI providers (`Copilot`, `Codex`, standalone `Antigravity CLI`, or local `Ollama`). Non-destructive commands run automatically; irreversible destructive commands pause for explicit **Allow & Run** / **Deny** confirmation.",
          "linux-electron":
            "# Ubuntu Linux Desktop & Localhost Web App\n\nThe web UI and backend bridge strictly bind to `127.0.0.1` and reject non-loopback `Host`, `Origin`, or client IP requests. Build native Ubuntu packages via `npm run dist:linux` (`.deb` and `AppImage`).",
        };
        return ok({
          id: q.id ?? "getting-started",
          title: q.id ?? "Guide",
          version: "0.3.84",
          content: guides[q.id ?? "getting-started"] ?? guides["getting-started"],
        });
      }
      case "events":
        return ok({ items: this.events, next_cursor: null });
      case "announcementAudience": {
        const recipients = this.agents.filter((a) => a.id !== PREVIEW_IDS.mira && asBool(a.active));
        const proj = q.project ? this.projects.find((p) => p.id === q.project) : undefined;
        return ok({
          scope: q.scope ?? "global",
          project_id: q.project ?? null,
          epoch: proj ? asNumber(proj.epoch) ?? 1 : 1,
          recipients: recipients.map((a) => ({ id: a.id, name: a.name })),
        });
      }
      case "sharing": {
        const targetId = q.id ?? PREVIEW_IDS.atlas;
        const agent = this.agents.find((a) => a.id === targetId);
        if (!agent) {
          throw { code: "not-found", message: `Agent ${targetId} not found.`, retryable: false };
        }
        const record = this.sharingByAgent[targetId] ?? {
          agent_id: targetId,
          terminals: [],
          terminal_id: "",
          screen_id: "",
          terminal_backend: "",
          terminal_status: "",
          screen_status: "",
          protected: false,
          follow_execution: true,
          revision: 0,
          selection_revision: 0,
          updated_at: 0,
        };
        return ok({ ...record, server_observed_at: now });
      }
      case "sharingSessions": {
        const targetId = q.id ?? PREVIEW_IDS.atlas;
        const items = this.sessions
          .filter((s) => {
            if (asString(s.target_id) !== targetId) return false;
            if (asString(s.purpose) !== "sharing") return false;
            const st = asString(s.state) ?? "";
            if (st !== "consented" && st !== "active") return false;
            const exp = asNumber(s.expires_at) ?? 0;
            return exp === 0 || exp > now;
          })
          .map((s) => ({ ...s, server_observed_at: now }));
        return ok({ items });
      }
      case "repositories": {
        let list = [...this.repositories].sort((a, b) =>
          (asString(a.id) ?? "").localeCompare(asString(b.id) ?? ""),
        );
        if (q.project) {
          list = list.filter((r) => asString(r.project_id) === q.project);
        }
        const limit = q.limit ?? 50;
        const offset = q.cursor ? Number.parseInt(q.cursor, 10) || 0 : 0;
        const page = list.slice(offset, offset + limit);
        return ok(
          offset + limit < list.length
            ? { items: page, next_cursor: String(offset + limit) }
            : { items: page },
        );
      }
      case "repository": {
        const found = this.repositories.find((r) => r.id === q.id);
        if (!found) {
          throw { code: "not-found", message: `Repository ${q.id} not found.`, retryable: false };
        }
        return ok(found);
      }
      case "products": {
        let list = [...this.products].sort((a, b) =>
          (asString(a.id) ?? "").localeCompare(asString(b.id) ?? ""),
        );
        if (q.project) {
          list = list.filter((p) => asString(p.project_id) === q.project);
        }
        const limit = q.limit ?? 50;
        const offset = q.cursor ? Number.parseInt(q.cursor, 10) || 0 : 0;
        const page = list.slice(offset, offset + limit);
        return ok(
          offset + limit < list.length
            ? { items: page, next_cursor: String(offset + limit) }
            : { items: page },
        );
      }
      case "product": {
        const found = this.products.find((p) => p.id === q.id);
        if (!found) {
          throw { code: "not-found", message: `Software product ${q.id} not found.`, retryable: false };
        }
        return ok(found);
      }
      case "build": {
        const found = this.builds.find((b) => b.id === q.id);
        if (!found) {
          throw { code: "not-found", message: `Software build ${q.id} not found.`, retryable: false };
        }
        return ok(found);
      }
      case "releases": {
        const productId = q.product ?? "";
        const prod = this.products.find((p) => p.id === productId);
        if (!prod) {
          throw { code: "not-found", message: `Software product ${productId} not found.`, retryable: false };
        }
        const list = this.releases
          .filter((r) => asString((r.manifest as JSONObject | undefined)?.product_id) === productId)
          .sort((a, b) => (asString(a.id) ?? "").localeCompare(asString(b.id) ?? ""));
        const limit = q.limit ?? 50;
        const offset = q.cursor ? Number.parseInt(q.cursor, 10) || 0 : 0;
        const page = list.slice(offset, offset + limit);
        return ok(
          offset + limit < list.length
            ? { items: page, next_cursor: String(offset + limit) }
            : { items: page },
        );
      }
      case "release": {
        const found = this.releases.find((r) => r.id === q.id);
        if (!found) {
          throw { code: "not-found", message: `Software release ${q.id} not found.`, retryable: false };
        }
        return ok(found);
      }
      default:
        throw {
          code: "invalid",
          message: `Unsupported observer query kind: ${String((q as { kind?: unknown }).kind ?? "")}`,
          retryable: false,
        };
    }
  }

  private syncSupportParent(child: JSONObject, now: number): void {
    const link = asObject(child.support_for);
    if (!link || asBool(link.dismissed) === true) return;
    const parentId = asString(link.task_id);
    const childId = asString(child.id);
    if (!parentId || !childId) return;
    const parentIdx = this.tasks.findIndex((t) => t.id === parentId);
    if (parentIdx === -1) return;
    const parent = this.tasks[parentIdx];
    const requests = extractItems(parent.support_requests);
    const reqIdx = requests.findIndex((r) => r.task_id === childId);
    if (reqIdx === -1) return;

    const priorSummary = requests[reqIdx];
    const nextSummary = buildSupportSummary(priorSummary, child);
    const currentDeps = (asArray(parent.pending_dependencies) ?? [])
      .map((id) => asString(id) ?? "")
      .filter(Boolean);
    const childDone = asString(child.status) === "done";
    const nextDeps = childDone
      ? currentDeps.filter((id) => id !== childId)
      : currentDeps.includes(childId)
        ? currentDeps
        : [...currentDeps, childId];

    const summaryChanged = JSON.stringify(priorSummary) !== JSON.stringify(nextSummary);
    const depsChanged =
      currentDeps.length !== nextDeps.length || currentDeps.some((id, i) => id !== nextDeps[i]);
    if (!summaryChanged && !depsChanged) return;

    const nextRequests = requests.map((r, i) => (i === reqIdx ? nextSummary : r));
    this.tasks[parentIdx] = {
      ...parent,
      support_requests: nextRequests,
      pending_dependencies: nextDeps,
      revision: (asNumber(parent.revision) ?? 1) + 1,
      updated_at: now,
    };
  }

  private refreshDependents(previousStatus: string, source: JSONObject, now: number): void {
    const sourceId = asString(source.id);
    const sourceProjectId = asString(source.project_id);
    const sourceStatus = asString(source.status) ?? "";
    if (!sourceId || !sourceProjectId || (previousStatus === "done") === (sourceStatus === "done")) {
      return;
    }
    const supportParentId = asString(asObject(source.support_for)?.task_id);
    const sourceDone = sourceStatus === "done";
    for (let i = 0; i < this.tasks.length; i += 1) {
      const waiter = this.tasks[i];
      if (waiter.id === sourceId || waiter.id === supportParentId) continue;
      if (waiter.project_id !== sourceProjectId || waiter.active_run || asBool(waiter.archived) === true) continue;
      const waiterStatus = asString(waiter.status) ?? "";
      if (TERMINAL_STATUSES.has(waiterStatus) || waiterStatus === "completed") continue;
      const currentDeps = (asArray(waiter.pending_dependencies) ?? [])
        .map((id) => asString(id) ?? "")
        .filter(Boolean);
      const dependsOn = (asArray(asObject(waiter.coordination)?.depends_on) ?? [])
        .map((id) => asString(id) ?? "")
        .filter(Boolean);
      let nextDeps = currentDeps;
      if (sourceDone) {
        if (!currentDeps.includes(sourceId)) continue;
        nextDeps = currentDeps.filter((id) => id !== sourceId);
      } else {
        if (!dependsOn.includes(sourceId) || currentDeps.includes(sourceId)) continue;
        nextDeps = [...currentDeps, sourceId];
      }
      this.tasks[i] = {
        ...waiter,
        pending_dependencies: nextDeps,
        revision: (asNumber(waiter.revision) ?? 1) + 1,
        updated_at: now,
      };
    }
  }

  public mutate(mutation: Mutation, operationId: string): CLIResponse {
    const mutationKey = JSON.stringify(mutation);
    const existing = this.receipts.get(operationId);
    if (existing) {
      if (existing.mutationKey !== mutationKey) {
        throw {
          code: "conflict",
          message: "Operation ID was already used for a different mutation.",
          retryable: false,
        };
      }
      return {
        data: existing.result,
        operation_id: operationId,
        warnings: ["Replayed exact preview receipt."],
      };
    }

    const now = Math.floor(Date.now() / 1000);
    const body = mutation.body ?? {};
    let result: JSONValue = { ok: true };
    const warnings = ["Preview mode: simulated in memory. Nothing was published to a live server."];

    switch (mutation.kind) {
      case "taskCreate": {
        const id = makeHexId("task", 10000 + this.seq++);
        const adhoc = body.project_id === PREVIEW_IDS.adhocProject;
        const mode = completionMode(body.completion_mode);
        const owner = asString(asObject(body.coordination)?.owner_id);
        if (!mode || (mode.value === "finish-it" && (!owner || !this.agents.some((a) => a.id === owner && a.active)))) {
          throw { code: "invalid", message: "Choose a supported mode and active owner.", retryable: false };
        }
        const projectId = asString(body.project_id) || PREVIEW_IDS.project;
        const dependsOn = (asArray(asObject(body.coordination)?.depends_on) ?? [])
          .map((dep) => asString(dep) ?? "")
          .filter(Boolean);
        const pendingDependencies = dependsOn.filter((depId) => {
          const depTask = this.tasks.find((t) => t.id === depId && t.project_id === projectId);
          return !depTask || asString(depTask.status) !== "done";
        });
        const task: JSONObject = {
          id,
          title: asString(body.title) || "Untitled task",
          project_id: projectId,
          assignee_id: mode.value === "finish-it" ? owner! : asString(body.assignee_id) || (adhoc ? PREVIEW_IDS.mira : ""),
          ...(mode.value !== "collaborative" && { completion_mode: mode.value }),
          ...(body.coordination && { coordination: body.coordination }),
          ...(pendingDependencies.length > 0 && { pending_dependencies: pendingDependencies }),
          ...(body.policy && { policy: body.policy }),
          status: asString(body.status) || (adhoc ? "todo" : "draft"),
          priority: asNumber(body.priority) ?? DEFAULT_TASK_PRIORITY_RANK,
          importance: asNumber(body.importance) ?? 2,
          provider: asString(body.provider) || "",
          model: asString(body.model) || "",
          description: asString(body.description) || "",
          acceptance_criteria: asString(body.acceptance_criteria) || "",
          revision: 1,
          spec_generation: 1,
          result_generation: 0,
          repetitive: asBool(body.repetitive) ?? false,
          archived: false,
          created_at: now,
          updated_at: now,
        };
        this.tasks.unshift(task);
        result = task;
        break;
      }
      case "taskChange": {
        const idx = this.tasks.findIndex((t) => t.id === mutation.target);
        if (idx === -1) throw { code: "not-found", message: "Task not found.", retryable: false };
        const current = this.tasks[idx];
        const currentRev = asNumber(current.revision) ?? 1;
        if (
          asString(body.kind) === "verify" ||
          "verified" in body ||
          "verification_note" in body
        ) {
          const payload = validateTaskVerifyBody(body);
          if (mutation.revision !== undefined && mutation.revision !== currentRev) {
            throw { code: "conflict", message: "revision changed; reload and retry", retryable: false };
          }
          const actor = this.agents[0];
          const actorId = asString(actor?.id) ?? PREVIEW_IDS.mira;
          const project = this.projects.find((p) => asString(p.id) === asString(current.project_id));
          const delegates = (asArray(project?.delegates) ?? []).map((d) => asString(d) ?? "");
          const policy = asObject(current.policy);
          const requiredActors = (asArray(policy?.required_actors) ?? []).map((a) => asString(a) ?? "");
          const independentVerification = asBool(policy?.independent_verification) === true;
          const assigneeId = asString(current.assignee_id) ?? "";
          const isAuthorized =
            asBool(actor?.active) !== false &&
            asBool(actor?.banned) !== true &&
            asBool(project?.archived) !== true &&
            (asBool(actor?.founder) === true || delegates.includes(actorId)) &&
            (requiredActors.length === 0 || requiredActors.includes(actorId)) &&
            (!independentVerification || actorId !== assigneeId);
          if (!isAuthorized) {
            throw {
              code: "permission-denied",
              message: "actor does not satisfy current verification authority/policy",
              retryable: false,
            };
          }
          const currentSpecGen = asNumber(current.spec_generation) ?? 1;
          const currentResultGen = asNumber(current.result_generation) ?? 0;
          if (
            payload.spec_generation !== currentSpecGen ||
            payload.result_generation !== currentResultGen
          ) {
            throw {
              code: "conflict",
              message: "specification or result changed",
              retryable: false,
            };
          }
          const resultObj = asObject(current.result);
          const resultSpecGen = asNumber(resultObj?.spec_generation);
          if (
            asString(current.status) !== "completed" ||
            !resultObj ||
            (resultSpecGen !== undefined && resultSpecGen !== currentSpecGen) ||
            current.active_run
          ) {
            throw {
              code: "prerequisite",
              message: "only a current completed result can be verified",
              retryable: false,
            };
          }
          const projectEpoch = asNumber(project?.epoch) ?? 1;
          const previousStatus = asString(current.status) ?? "";
          if (payload.decision === "accept") {
            const updated: JSONObject = {
              ...current,
              status: "done",
              waiting: null,
              verification: {
                actor_id: actorId,
                spec_generation: currentSpecGen,
                result_generation: currentResultGen,
                project_epoch: projectEpoch,
                at: now,
                operation_id: operationId,
              },
              revision: currentRev + 1,
              updated_at: now,
            };
            this.tasks[idx] = updated;
            this.syncSupportParent(updated, now);
            this.refreshDependents(previousStatus, updated, now);
            result = updated;
            break;
          }
          const mentionSuffix = assigneeId && assigneeId !== actorId ? ` @{${assigneeId}}` : "";
          const reworkEntry: JSONObject = {
            id: makeHexId("comment", 50000 + this.seq++),
            task_id: mutation.target ?? "",
            kind: "comment",
            author_id: actorId,
            body: `Verification of result ${currentResultGen}, rework: ${payload.reason}${mentionSuffix}`,
            review: {
              spec_generation: currentSpecGen,
              result_generation: currentResultGen,
              decision: "rework",
            },
            parent_id: null,
            generation: 1,
            revision: 1,
            created_at: now,
            updated_at: now,
            edited_at: null,
            attachments: [],
          };
          this.entries.push(reworkEntry);
          const nextSpecGen = currentSpecGen + 1;
          const independentReadiness = asBool(policy?.independent_readiness) === true;
          const canGrantReadiness =
            Boolean(assigneeId) &&
            Boolean(asString(current.description)?.trim()) &&
            Boolean(asString(current.acceptance_criteria)?.trim()) &&
            (!independentReadiness || actorId !== assigneeId);
          const updated: JSONObject = {
            ...current,
            status: "todo",
            spec_generation: nextSpecGen,
            rework_count: (asNumber(current.rework_count) ?? 0) + 1,
            discussion_generation: (asNumber(current.discussion_generation) ?? 0) + 1,
            waiting: null,
            verification: null,
            readiness: canGrantReadiness
              ? {
                  actor_id: actorId,
                  spec_generation: nextSpecGen,
                  project_epoch: projectEpoch,
                  at: now,
                  operation_id: operationId,
                }
              : null,
            revision: currentRev + 1,
            updated_at: now,
          };
          this.tasks[idx] = updated;
          this.syncSupportParent(updated, now);
          this.refreshDependents(previousStatus, updated, now);
          result = updated;
          break;
        }
        if (mutation.revision !== undefined && mutation.revision !== currentRev) {
          throw { code: "conflict", message: "Revision changed. Refresh before publishing.", retryable: false };
        }
        const requests = extractItems(current.support_requests);
        const project = this.projects.find((p) => p.id === current.project_id);
        const link = asObject(current.support_for);
        const parent = link && this.tasks.find((t) => t.id === link.task_id);
        let changes = { ...body };
        if (body.kind === "approve") {
          const actor = this.agents[0];
          const actorId = asString(actor?.id) ?? PREVIEW_IDS.mira;
          const delegates = (asArray(project?.delegates) ?? []).map((d) => asString(d) ?? "");
          const policy = asObject(current.policy);
          const requiredActors = (asArray(policy?.required_actors) ?? []).map((a) => asString(a) ?? "");
          const independentReadiness = asBool(policy?.independent_readiness) === true;
          const assigneeId = asString(current.assignee_id) ?? "";
          const isAuthorized =
            asBool(actor?.active) !== false &&
            asBool(actor?.banned) !== true &&
            asBool(project?.archived) !== true &&
            (asBool(actor?.founder) === true || delegates.includes(actorId)) &&
            (requiredActors.length === 0 || requiredActors.includes(actorId)) &&
            (!independentReadiness || actorId !== assigneeId);
          if (!isAuthorized) {
            throw {
              code: "permission-denied",
              message: "actor does not satisfy current readiness authority/policy",
              retryable: false,
            };
          }
          if (
            body.spec_generation !== current.spec_generation ||
            pendingSupport(current).length > 0 ||
            (asArray(current.pending_dependencies) ?? []).length > 0 ||
            (body.project_epoch !== undefined && body.project_epoch !== project?.epoch)
          ) {
            throw { code: "conflict", message: "Review the current specification and outstanding support.", retryable: false };
          }
          if (
            !assigneeId ||
            !asString(current.description)?.trim() ||
            !asString(current.acceptance_criteria)?.trim() ||
            current.waiting ||
            current.active_run
          ) {
            throw {
              code: "prerequisite",
              message: "Readiness requires an assignee, instructions, acceptance criteria, and no active run or blocker.",
              retryable: false,
            };
          }
          changes = {
            readiness: {
              spec_generation: current.spec_generation,
              project_epoch: project?.epoch ?? 1,
              actor_id: actorId,
              at: now,
              operation_id: operationId,
            },
          };
        } else if (body.kind === "completion-mode") {
          const mode = completionMode(body.completion_mode);
          const owner = asString(body.agent_id) || asString(current.assignee_id);
          if (!mode || link || pendingSupport(current).length || current.active_run || current.repetitive ||
              (mode.value === "finish-it" && (!owner || !this.agents.some((a) => a.id === owner && a.active)))) {
            throw { code: "prerequisite", message: "Review the current owner, task state and support requests.", retryable: false };
          }
          changes = { completion_mode: mode.value, readiness: null, spec_generation: (asNumber(current.spec_generation) ?? 1) + 1 };
          if (mode.value === "finish-it" && owner) {
            changes.assignee_id = owner;
            changes.coordination = { ...asObject(current.coordination), owner_id: owner };
          }
        } else if (body.kind === "request-support") {
          if (current.completion_mode !== "finish-it" || current.active_run || current.waiting || link) {
            throw { code: "prerequisite", message: "Support requires an available owner in Finish it mode.", retryable: false };
          }
          const input = asObject(body.support_request);
          const { capability, outcome, acceptance_criteria } = supportInput(
            asString(input?.capability) ?? "", asString(input?.outcome) ?? "", asString(input?.acceptance_criteria) ?? "",
          );
          const id = makeHexId("task", 10000 + this.seq++);
          // Preview has no live workload or execution slots. Keep requests in the delegate's queue.
          const escalation = "Preview has no live workers. Assign this draft manually.";
          const summary = { task_id: id, capability, outcome, status: "draft", priority: current.priority, escalation };
          this.tasks.push({
            id, title: outcome, project_id: current.project_id, status: "draft", priority: current.priority,
            importance: current.importance, parent_id: current.id, description: outcome, acceptance_criteria,
            policy: { required_actors: [], independent_readiness: true, independent_verification: true },
            support_for: { capability, task_id: current.id, owner_id: current.assignee_id, escalation },
            spec_generation: 1, result_generation: 0, discussion_generation: 0, revision: 1, created_at: now, updated_at: now,
          });
          changes = { support_requests: [...requests, summary], pending_dependencies: [...(asArray(current.pending_dependencies) ?? []), id] };
        } else if (body.kind === "dismiss-support") {
          const childIndex = this.tasks.findIndex((t) => t.id === body.support_task_id && asObject(t.support_for)?.task_id === current.id);
          const child = this.tasks[childIndex];
          if (!child || child.active_run || child.status === "completed") {
            throw { code: "prerequisite", message: "Review the linked request before dismissing it.", retryable: false };
          }
          this.tasks[childIndex] = { ...child, status: "cancelled", revision: (asNumber(child.revision) ?? 1) + 1,
            support_for: { ...asObject(child.support_for), dismissed: true, escalation: "" } };
          changes = { support_requests: requests.filter((r) => r.task_id !== body.support_task_id),
            pending_dependencies: (asArray(current.pending_dependencies) ?? []).filter((id) => id !== body.support_task_id) };
        } else if (body.kind === "inherit-priority") {
          if (!parent || !link?.priority_override) throw { code: "invalid", message: "No separate priority to clear.", retryable: false };
          changes = { priority: parent.priority, support_for: { ...link, priority_override: false } };
        } else if (body.kind === "edit" || body.kind === "status" || body.kind === "assign") {
          delete changes.kind;
          delete changes.reason;
          if (body.kind === "edit" && body.priority !== undefined) {
            if (link) changes.support_for = { ...link, priority_override: true };
            if (requests.length) {
              changes.support_requests = requests.map((r) => {
                if (r.priority_override || ["done", "cancelled", "wont-do"].includes(String(r.status))) return r;
                const childIndex = this.tasks.findIndex((t) => t.id === r.task_id);
                if (childIndex < 0) return r;
                const child = this.tasks[childIndex];
                this.tasks[childIndex] = { ...child, priority: body.priority, revision: (asNumber(child.revision) ?? 1) + 1 };
                return { ...r, priority: body.priority };
              });
            }
          }
          if (body.kind === "assign") {
            const agent = this.agents.find((a) => a.id === body.agent_id);
            if ((current.completion_mode === "finish-it" && current.assignee_id !== body.agent_id) ||
                (link && (!agent || !canSupportTask(agent, current, project)))) {
              throw { code: "denied", message: "Choose an eligible supporter and retain the owner.", retryable: false };
            }
            if (link) changes.support_for = { ...link, escalation: "", automatic: false };
            if (current.assignee_id && current.assignee_id !== body.agent_id) {
              changes.handoff_count = (asNumber(current.handoff_count) ?? 0) + 1;
            }
            changes.assignee_id = body.agent_id;
            delete changes.agent_id;
          }
        }
        const previousStatus = asString(current.status) ?? "";
        const updated: JSONObject = {
          ...current,
          ...changes,
          revision: currentRev + 1,
          updated_at: now,
        };
        this.tasks[idx] = updated;
        this.syncSupportParent(updated, now);
        this.refreshDependents(previousStatus, updated, now);
        result = updated;
        break;
      }
      case "commentAdd":
      case "worklog": {
        if (mutation.kind === "worklog") {
          if (
            (body.parent_id !== undefined && body.parent_id !== null) ||
            (body.reply_to_id !== undefined && body.reply_to_id !== null)
          ) {
            throw {
              code: "invalid",
              message: "replies must reference a comment in this task",
              retryable: false,
            };
          }
        }
        let parentId: string | null = null;
        if (mutation.kind === "commentAdd" && body.parent_id !== undefined && body.parent_id !== null) {
          const candidate = asString(body.parent_id)?.trim() ?? "";
          if (!candidate || !isValidCommentReplyParentId(candidate)) {
            throw {
              code: "invalid",
              message: "replies must reference a comment in this task",
              retryable: false,
            };
          }
          const parentEntry = this.entries.find((e) => e.id === candidate);
          if (!parentEntry) {
            throw {
              code: "not-found",
              message: "Parent comment not found.",
              retryable: false,
            };
          }
          if (parentEntry.task_id !== mutation.target || parentEntry.kind !== "comment") {
            throw {
              code: "invalid",
              message: "replies must reference a comment in this task",
              retryable: false,
            };
          }
          parentId = candidate;
        }
        const entry: JSONObject = {
          id: makeHexId("entry", 50000 + this.seq++),
          task_id: mutation.target ?? "",
          kind: mutation.kind === "worklog" ? "worklog" : "comment",
          author_id: PREVIEW_IDS.mira,
          body: asString(body.body) || "",
          parent_id: parentId,
          revision: 1,
          created_at: now,
          edited_at: null,
          attachments: asArray(body.attachments) ?? [],
        };
        this.entries.push(entry);
        result = entry;
        break;
      }
      case "commentEdit": {
        const idx = this.entries.findIndex((e) => e.id === mutation.target);
        if (idx === -1) throw { code: "not-found", message: "Comment not found.", retryable: false };
        this.entries[idx] = {
          ...this.entries[idx],
          body: asString(body.body) ?? this.entries[idx].body,
          revision: (asNumber(this.entries[idx].revision) ?? 1) + 1,
          edited_at: now,
        };
        result = this.entries[idx];
        break;
      }
      case "roomCreate": {
        const kind = asString(body.kind) || "group";
        const requestedMembers = asArray(body.member_ids) ?? asArray(body.members) ?? [];
        const members = Array.from(
          new Set([
            PREVIEW_IDS.mira,
            ...requestedMembers.map((m) => asString(m) ?? "").filter(Boolean),
          ]),
        );
        const room: JSONObject = {
          id: makeHexId("room", 20000 + this.seq++),
          kind,
          name: asString(body.name) || (kind === "group" ? "New Group" : ""),
          project_id: asString(body.project_id) ?? null,
          member_ids: members,
          members,
          unread_count: 0,
          mention_count: 0,
          last_message_at: now,
          last_message_preview: "Conversation created",
          last_sender_id: PREVIEW_IDS.mira,
          revision: 1,
        };
        this.rooms.unshift(room);
        result = room;
        break;
      }
      case "roomChange": {
        const idx = this.rooms.findIndex((r) => r.id === mutation.target);
        if (idx === -1) throw { code: "not-found", message: "Room not found.", retryable: false };
        const existingMembers = (asArray(this.rooms[idx].member_ids) ?? asArray(this.rooms[idx].members) ?? []).map((m) => asString(m) ?? "");
        const added = (asArray(body.add_member_ids) ?? asArray(body.add_members) ?? []).map((m) => asString(m) ?? "").filter(Boolean);
        const updatedMembers = Array.from(new Set([...existingMembers, ...added]));
        this.rooms[idx] = {
          ...this.rooms[idx],
          name: asString(body.name) ?? this.rooms[idx].name,
          member_ids: updatedMembers,
          members: updatedMembers,
          revision: (asNumber(this.rooms[idx].revision) ?? 1) + 1,
        };
        result = this.rooms[idx];
        break;
      }
      case "roomSend": {
        const room = this.rooms.find((r) => r.id === mutation.target);
        if (!room) throw { code: "not-found", message: "Room not found.", retryable: false };
        const msg: JSONObject = {
          id: makeHexId("rmsg", 30000 + this.seq++),
          room_id: mutation.target ?? "",
          sender_id: PREVIEW_IDS.mira,
          origin: asString(body.origin) ?? "human",
          ai_origin: asString(body.origin) === "ai",
          body: asString(body.body) || "",
          reply_to_id: asString(body.reply_to_id) ?? null,
          attachments: asArray(body.attachment_ids) ?? asArray(body.attachments) ?? [],
          created_at: now,
          read_by: [PREVIEW_IDS.mira],
        };
        this.roomMessages.push(msg);
        room.last_message_at = now;
        room.last_message_preview = asString(body.body) || "Attachment shared";
        room.last_sender_id = PREVIEW_IDS.mira;
        result = msg;
        break;
      }
      case "roomRead":
      case "roomMessageRead": {
        const room = this.rooms.find((r) => r.id === mutation.target);
        if (room) {
          room.unread_count = 0;
          room.mention_count = 0;
        }
        for (const m of this.roomMessages) {
          if (m.room_id === mutation.target || m.id === mutation.target) {
            const rb = (asArray(m.read_by) ?? []).map((x) => asString(x) ?? "");
            if (!rb.includes(PREVIEW_IDS.mira)) {
              m.read_by = [...rb, PREVIEW_IDS.mira];
            }
          }
        }
        result = { acknowledged: true, read_at: now };
        break;
      }
      case "messageSend": {
        const recipient = asString(body.recipient_id) ?? asString(body.to) ?? PREVIEW_IDS.atlas;
        const msg: JSONObject = {
          id: makeHexId("msg", 40000 + this.seq++),
          sender_id: PREVIEW_IDS.mira,
          recipient_id: recipient,
          from: PREVIEW_IDS.mira,
          to: recipient,
          body: asString(body.body) || "",
          urgent: asBool(body.urgent) ?? false,
          handled: false,
          read_at: null,
          created_at: now,
        };
        this.messages.unshift(msg);
        result = msg;
        break;
      }
      case "messageRead": {
        const msg = this.messages.find((m) => m.id === mutation.target);
        if (msg && !msg.read_at) msg.read_at = now;
        result = msg ?? { id: mutation.target ?? "", read_at: now };
        break;
      }
      case "mentionAcknowledge": {
        const m = this.mentions.find((x) => x.id === mutation.target);
        if (m) m.handled = true;
        result = m ?? { id: mutation.target ?? "", handled: true };
        break;
      }
      case "projectCreate": {
        const proj: JSONObject = {
          id: makeHexId("project", 60000 + this.seq++),
          name: asString(body.name) || "Untitled Project",
          description: asString(body.description) || "",
          owner_id: PREVIEW_IDS.mira,
          delegates: asArray(body.delegates) ?? [],
          revision: 1,
          epoch: 1,
          archived: false,
          updated_at: now,
        };
        this.projects.push(proj);
        result = proj;
        break;
      }
      case "projectChange": {
        const idx = this.projects.findIndex((p) => p.id === mutation.target);
        if (idx === -1) throw { code: "not-found", message: "Project not found.", retryable: false };
        if ("support_routes" in body) {
          if (mutation.revision !== this.projects[idx].revision) {
            throw { code: "conflict", message: "Project changed. Refresh before publishing.", retryable: false };
          }
          const routes = supportRoutes(body.support_routes);
          if (!routes) throw { code: "invalid", message: "Check capability routes.", retryable: false };
          checkedRoutes(routes);
        }
        this.projects[idx] = {
          ...this.projects[idx],
          ...("support_routes" in body ? { support_routes: body.support_routes } : body),
          revision: (asNumber(this.projects[idx].revision) ?? 1) + 1,
          epoch: (asNumber(this.projects[idx].epoch) ?? 1) + ("support_routes" in body ? 0 : 1),
          updated_at: now,
        };
        result = this.projects[idx];
        break;
      }
      case "noteSet": {
        const scope = asString(body.scope) ?? "";
        const targetId = scope === "company" ? "" : (asString(body.target_id) ?? "");
        const content = asString(body.content);
        const reason = asString(body.reason) ?? "";
        const expectedRev = mutation.revision ?? asNumber(body.expected_revision) ?? 0;
        if (expectedRev < 0 || content === undefined) {
          throw {
            code: "invalid",
            message: "notes require content (empty clears it) and a nonnegative expected_revision",
            retryable: false,
          };
        }
        if (content.includes("\0") || utf8ByteLength(content) > MAX_NOTE_CONTENT_BYTES) {
          throw {
            code: "invalid",
            message: "shared notes is empty, too long, or contains a NUL byte",
            retryable: false,
          };
        }
        if (validateNoteChangeReason(reason)) {
          throw {
            code: "invalid",
            message: "notes change reason is empty, too long, or contains a NUL byte",
            retryable: false,
          };
        }
        if (
          (scope === "company" && asString(body.target_id)) ||
          (scope === "project" && !targetId.startsWith("project_")) ||
          (scope === "agent" && !targetId.startsWith("agent_")) ||
          !["company", "project", "agent"].includes(scope)
        ) {
          throw {
            code: "invalid",
            message:
              "notes require scope company without a target, project with a project ID, or agent with an agent ID",
            retryable: false,
          };
        }
        const key = scope === "company" ? "company" : `${scope}:${targetId}`;
        const prev = this.notes[key];
        const prevRev = asNumber(prev?.revision) ?? 0;
        if (prevRev !== expectedRev) {
          throw {
            code: "conflict",
            message: "notes revision changed; read the current document before editing",
            retryable: false,
          };
        }
        const noteId = scope === "company" ? "note_company" : `note_${targetId}`;
        const note: JSONObject = {
          id: noteId,
          scope,
          target_id: targetId,
          content,
          revision: prevRev + 1,
          created_by: asString(prev?.created_by) ?? PREVIEW_IDS.mira,
          created_at: asNumber(prev?.created_at) ?? now,
          updated_by: PREVIEW_IDS.mira,
          updated_at: now,
        };
        this.notes[key] = note;
        const priorHistory = this.noteHistories[key] ?? [];
        this.noteHistories[key] = [
          {
            sequence: priorHistory.length + 1,
            source_id: noteId,
            actor_id: PREVIEW_IDS.mira,
            action: "set",
            reason,
            created_at: now,
            snapshot: note,
            revision: prevRev + 1,
          },
          ...priorHistory,
        ].slice(0, 10);
        result = note;
        break;
      }
      case "knowledgePut": {
        const name = asString(body.name) || "note";
        const kind = asString(body.kind) || "memory";
        const id = asString(body.id) || `${kind}:${name}`;
        const idx = this.knowledge.findIndex((k) => k.id === id);
        const item: JSONObject = {
          id,
          kind,
          name,
          content: asString(body.content) ?? "",
          revision: idx >= 0 ? (asNumber(this.knowledge[idx].revision) ?? 1) + 1 : 1,
          selected: asBool(body.selected) ?? false,
          archived: asBool(body.archived) ?? false,
          updated_at: now,
        };
        if (idx >= 0) this.knowledge[idx] = item;
        else this.knowledge.unshift(item);
        result = item;
        break;
      }
      case "mode": {
        const agent = this.agents.find((a) => a.id === mutation.target);
        if (!agent) throw { code: "not-found", message: "Agent not found.", retryable: false };
        agent.mode = asString(body.mode) === "ai" ? "ai" : "manual";
        agent.revision = (asNumber(agent.revision) ?? 1) + 1;
        result = agent;
        break;
      }
      case "status": {
        const mira = this.agents.find((a) => a.id === PREVIEW_IDS.mira);
        if (mira) {
          mira.status = { text: asString(body.text) ?? "", stale: false };
        }
        result = { text: asString(body.text) ?? "", updated_at: now };
        break;
      }
      case "agentPreferences": {
        const agent = this.agents.find((a) => a.id === mutation.target);
        if (!agent) throw { code: "not-found", message: "Agent not found.", retryable: false };
        if (body.provider !== undefined) agent.preferred_provider = body.provider;
        if (body.model !== undefined) agent.preferred_model = body.model;
        agent.revision = (asNumber(agent.revision) ?? 1) + 1;
        result = agent;
        break;
      }
      case "preferences": {
        this.localPreferences = { ...this.localPreferences, ...body };
        result = this.localPreferences;
        break;
      }
      case "usageReset": {
        const aid = mutation.target ?? "";
        const prev = this.usageResets[aid];
        this.usageResets[aid] = {
          revision: (prev?.revision ?? 1) + 1,
          resetIndex: this.usageEvents.length,
          resetAt: now,
          reason: asString(body.reason) || "Founder counter reset",
        };
        this.syncAgentUsages();
        result = this.buildAgentUsage(aid);
        break;
      }
      case "announcementSend": {
        const title = asString(body.title) || "Announcement";
        const kind = asString(body.kind) || "request";
        const text = asString(body.body) || "";
        const recipients = (asArray(body.recipient_ids) ?? asArray(body.recipients))
          ?.map((r) => asString(r) ?? "")
          .filter(Boolean) ?? [PREVIEW_IDS.atlas, PREVIEW_IDS.ember];
        for (const r of recipients) {
          this.messages.unshift({
            id: makeHexId("msg", 70000 + this.seq++),
            sender_id: PREVIEW_IDS.mira,
            recipient_id: r,
            from: PREVIEW_IDS.mira,
            to: r,
            body: `[${kind.toUpperCase()}] ${title}\n\n${text}`,
            urgent: kind === "upgrade-request" || kind === "upgrade",
            handled: false,
            read_at: null,
            created_at: now,
          });
        }
        result = { delivered: recipients.length, kind, title, created_at: now };
        break;
      }
      case "fileBegin": {
        const id = makeHexId("file", 80000 + this.seq++);
        const f: JSONObject = {
          id,
          name: asString(body.name) || "upload.bin",
          mime_type: asString(body.mime_type) || "application/octet-stream",
          size: asNumber(body.size) ?? 0,
          owner_id: PREVIEW_IDS.mira,
          recipient_id: asString(body.recipient_id) ?? null,
          published: asBool(body.published) ?? false,
          shared_with: asArray(body.shared_with) ?? [],
          deleted: false,
          auto_delete_after_download: asBool(body.auto_delete_after_download) ?? false,
          sha256: "preview-sha256-" + id.slice(-12),
          created_at: now,
          published_at: asBool(body.published) ? now : null,
          preview_url: asString(body.preview_url) ?? null,
          text_preview: asString(body.text_preview) ?? null,
        };
        this.files.unshift(f);
        result = f;
        break;
      }
      case "filePublish": {
        const f = this.files.find((x) => x.id === mutation.target);
        if (!f) throw { code: "not-found", message: "File not found.", retryable: false };
        f.published = true;
        f.published_at = now;
        result = f;
        break;
      }
      case "fileGrant": {
        const f = this.files.find((x) => x.id === mutation.target);
        if (!f) throw { code: "not-found", message: "File not found.", retryable: false };
        const grantee = asString(body.agent_id) ?? "";
        const revoke = asBool(body.revoke) ?? false;
        const current = (asArray(f.shared_with) ?? []).map((x) => asString(x) ?? "");
        f.shared_with = revoke
          ? current.filter((x) => x !== grantee)
          : Array.from(new Set([...current, grantee].filter(Boolean)));
        result = f;
        break;
      }
      case "fileDelete": {
        const f = this.files.find((x) => x.id === mutation.target);
        if (!f) throw { code: "not-found", message: "File not found.", retryable: false };
        f.deleted = true;
        result = f;
        break;
      }
      case "publicationCreate": {
        const id = makeHexId("pub", 85000 + this.seq++);
        const verId = makeHexId("pubver", 85000 + this.seq++);
        const pub: JSONObject = {
          id,
          kind: asString(body.kind) || "diary",
          title: asString(body.title) || "Untitled Publication",
          scope: asString(body.scope) || "company",
          target_id: asString(body.target_id) || "",
          body: asString(body.body) || "",
          creator_id: PREVIEW_IDS.mira,
          updater_id: PREVIEW_IDS.mira,
          allow_project_delegates: asBool(body.allow_project_delegates) ?? false,
          archived: false,
          revision: 1,
          latest_version_id: verId,
          created_at: now,
          updated_at: now,
          versions: [
            { id: verId, revision: 1, author_id: PREVIEW_IDS.mira, created_at: now, summary: "Initial version." },
          ],
        };
        this.publications.unshift(pub);
        result = pub;
        break;
      }
      case "publicationChange": {
        const idx = this.publications.findIndex((p) => p.id === mutation.target);
        if (idx === -1) throw { code: "not-found", message: "Publication not found.", retryable: false };
        const prev = this.publications[idx];
        const nextRev = (asNumber(prev.revision) ?? 1) + 1;
        const verId = makeHexId("pubver", 86000 + this.seq++);
        const versions = [
          { id: verId, revision: nextRev, author_id: PREVIEW_IDS.mira, created_at: now, summary: asString(body.reason) || "Updated publication." },
          ...((asArray(prev.versions) as JSONObject[]) ?? []),
        ];
        this.publications[idx] = {
          ...prev,
          title: asString(body.title) ?? prev.title,
          body: asString(body.body) ?? prev.body,
          archived: body.archived !== undefined ? asBool(body.archived) ?? false : prev.archived,
          revision: nextRev,
          latest_version_id: verId,
          updater_id: PREVIEW_IDS.mira,
          updated_at: now,
          versions,
        };
        result = this.publications[idx];
        break;
      }
      case "assistanceGrant": {
        const targetId = asString(body.target_id) ?? asString(body.agent_id) ?? PREVIEW_IDS.atlas;
        const grant: JSONObject = {
          id: makeHexId("assistance", 90000 + this.seq++),
          target_id: targetId,
          requester_id: PREVIEW_IDS.mira,
          project_id: asString(body.project_id) ?? PREVIEW_IDS.project,
          provider: asString(body.provider) || "copilot",
          mode: asString(body.mode) || "tmux",
          purpose: asString(body.purpose) || "authentication",
          active: true,
          revision: 1,
          created_by: PREVIEW_IDS.mira,
          created_at: now,
          updated_at: now,
          reason: asString(body.reason) || "Founder assistance grant",
          expires_at: 0,
        };
        this.grants.unshift(grant);
        result = grant;
        break;
      }
      case "assistanceRevoke":
      case "sharingRevoke": {
        const g = this.grants.find((x) => x.id === mutation.target);
        if (!g) throw { code: "not-found", message: "Grant not found.", retryable: false };
        g.active = false;
        g.revision = (asNumber(g.revision) ?? 1) + 1;
        g.updated_at = now;
        result = g;
        break;
      }
      case "sharingSelect": {
        const targetId = mutation.target ?? "";
        const agent = this.agents.find((a) => a.id === targetId);
        if (!agent) throw { code: "not-found", message: "Agent not found.", retryable: false };
        const record = this.sharingByAgent[targetId];
        const currentRev = asNumber(record?.revision) ?? 0;
        if (!record || currentRev < 1) {
          throw {
            code: "prerequisite",
            message: "Target has not published sharing state yet.",
            retryable: false,
          };
        }
        if (mutation.revision !== undefined && mutation.revision !== currentRev) {
          throw {
            code: "conflict",
            message: "Sharing revision changed; reload before selecting again.",
            retryable: false,
          };
        }
        const activeInput = this.sessions.some(
          (s) =>
            asString(s.target_id) === targetId &&
            asString(s.purpose) === "sharing" &&
            ["consented", "active"].includes(asString(s.state) ?? "") &&
            asBool(s.input_granted) === true,
        );
        if (activeInput) {
          throw {
            code: "prerequisite",
            message: "Revoke the current input handoff before switching the selected resource.",
            retryable: false,
          };
        }
        const mode = asString(body.mode) ?? "";
        const resourceId = asString(body.resource_id) ?? "";
        if (mode === "tmux") {
          const terminals = (asArray(record.terminals) as JSONObject[] | undefined) ?? [];
          if (!terminals.some((t) => asString(t.id) === resourceId)) {
            throw {
              code: "prerequisite",
              message: "Selected terminal is not currently published by the target.",
              retryable: false,
            };
          }
          record.terminal_id = resourceId;
          record.follow_execution = resourceId === "execution";
        } else if (mode === "vnc") {
          const screens = (asArray(agent.screens) as JSONObject[] | undefined) ?? [];
          if (!screens.some((s) => asString(s.id) === resourceId)) {
            throw {
              code: "prerequisite",
              message: "Selected screen is not currently published by the target.",
              retryable: false,
            };
          }
          record.screen_id = resourceId;
        } else {
          throw { code: "invalid", message: "Sharing selection mode must be tmux or vnc.", retryable: false };
        }
        record.protected = asBool(body.protected) === true;
        record.revision = currentRev + 1;
        record.selection_revision = (asNumber(record.selection_revision) ?? 0) + 1;
        record.updated_at = now;
        for (const s of this.sessions) {
          if (
            asString(s.target_id) === targetId &&
            asString(s.purpose) === "sharing" &&
            ["consented", "active"].includes(asString(s.state) ?? "")
          ) {
            s.selection_revision = record.selection_revision;
            if (asString(s.mode) === "tmux") s.terminal_id = record.terminal_id;
            if (asString(s.mode) === "vnc") s.screen_id = record.screen_id;
            s.revision = (asNumber(s.revision) ?? 1) + 1;
          }
        }
        result = { ...record, server_observed_at: now };
        break;
      }
      case "sessionClose": {
        const s = this.sessions.find((x) => x.id === mutation.target);
        if (!s) throw { code: "not-found", message: "Session not found.", retryable: false };
        const action = asString(body.action) === "close" ? "closed" : "revoked";
        s.state = action;
        s.revision = (asNumber(s.revision) ?? 1) + 1;
        if (asString(s.purpose) === "sharing-input") {
          const parent = this.sessions.find((p) => p.id === s.parent_session_id);
          if (parent && parent.input_lease_id === s.id) {
            parent.input_requested_by = "";
            parent.input_granted = false;
            parent.input_lease_id = "";
            parent.input_epoch = (asNumber(parent.input_epoch) ?? 0) + 1;
            parent.revision = (asNumber(parent.revision) ?? 1) + 1;
          }
        } else if (asString(s.purpose) === "sharing" && asString(s.input_lease_id)) {
          const lease = this.sessions.find((l) => l.id === s.input_lease_id);
          if (lease) {
            lease.input_requested_by = "";
            lease.input_granted = false;
            if (asString(lease.state) === "consented") lease.state = "closed";
            lease.revision = (asNumber(lease.revision) ?? 1) + 1;
          }
          s.input_requested_by = "";
          s.input_granted = false;
        }
        result = { ...s, server_observed_at: now };
        break;
      }
      case "sharingReleaseInput": {
        const s = this.sessions.find((x) => x.id === mutation.target);
        if (!s) throw { code: "not-found", message: "Session not found.", retryable: false };
        s.input_requested_by = "";
        s.input_granted = false;
        s.input_epoch = (asNumber(s.input_epoch) ?? 0) + 1;
        s.revision = (asNumber(s.revision) ?? 1) + 1;
        if (asString(s.input_lease_id)) {
          const lease = this.sessions.find((l) => l.id === s.input_lease_id);
          if (lease) {
            lease.input_requested_by = "";
            lease.input_granted = false;
            if (asString(lease.state) === "consented") lease.state = "closed";
            lease.revision = (asNumber(lease.revision) ?? 1) + 1;
          }
        }
        result = { ...s, server_observed_at: now };
        break;
      }
      case "diagnosticRefresh":
      case "sessionRepair":
      case "runtimeReset":
      case "nativeRestart":
      case "localModelInit":
      case "signInRequest": {
        const opId = `op_preview_${this.seq++}`;
        const op: JSONObject = {
          id: opId,
          agent_id: mutation.target ?? PREVIEW_IDS.atlas,
          kind: mutation.kind,
          state: "queued",
          reason: asString(body.reason) || "Founder requested operation",
          created_at: now,
          preview: true,
        };
        this.operations[opId] = op;
        result = op;
        break;
      }
      case "workspaceBind": {
        const ws: JSONObject = {
          id: `ws_${this.seq++}`,
          project_id: asString(body.project_id) || PREVIEW_IDS.project,
          path: asString(body.path) || "/home/mira/workspace/project",
          enabled: true,
          git_branch: "main",
          clean: true,
        };
        this.workspaces.push(ws);
        result = ws;
        break;
      }
      case "workspaceEnable":
      case "workspaceDisable": {
        const ws = this.workspaces.find((w) => w.id === mutation.target);
        if (ws) ws.enabled = mutation.kind === "workspaceEnable";
        result = ws ?? { id: mutation.target ?? "", enabled: mutation.kind === "workspaceEnable" };
        break;
      }
      default:
        result = { ok: true, kind: mutation.kind, preview: true };
        break;
    }

    this.receipts.set(operationId, { mutationKey, result });
    this.events.unshift({
      id: `evt_${this.seq++}`,
      sequence: this.seq,
      kind: mutation.kind,
      summary: `Preview mutation '${mutation.kind}' applied locally.`,
      actor_id: PREVIEW_IDS.mira,
      created_at: now,
    });
    this.refreshSubscribers();
    return { data: result, operation_id: operationId, warnings };
  }
}

export function resolveEntityTitleFromCache(
  id: string,
  agents: JSONObject[],
  projects: JSONObject[],
  tasks: JSONObject[],
  files: JSONObject[],
  publications: JSONObject[],
  rooms: JSONObject[] = [],
): string | undefined {
  const agent = agents.find((a) => entityIdOf(a) === id);
  if (agent) return asString(agent.name);
  const project = projects.find((p) => entityIdOf(p) === id);
  if (project) return asString(project.name);
  const task = tasks.find((t) => entityIdOf(t) === id);
  if (task) return asString(task.title);
  const file = files.find((f) => entityIdOf(f) === id);
  if (file) return asString(file.name);
  const room = rooms.find((r) => entityIdOf(r) === id);
  if (room) {
    const explicit = asString(room.name)?.trim();
    if (explicit) return explicit;
    if (asString(room.kind) === "project") {
      const projId = asString(room.project_id);
      const proj = projId ? projects.find((p) => entityIdOf(p) === projId) : undefined;
      const projName = asString(proj?.name);
      if (projName) return `#${projName}`;
    }
  }
  const pub = publications.find((p) => entityIdOf(p) === id);
  if (pub) return asString(pub.title);
  const pubByVersion = publications.find((p) => {
    if (asString(p.version_id) === id || asString(p.latest_version_id) === id) return true;
    const versions = asArray(p.versions);
    return Boolean(versions?.some((v) => asString(asObject(v)?.id) === id));
  });
  if (pubByVersion) {
    const title = asString(pubByVersion.title);
    return title ? `${title} (version)` : undefined;
  }
  const noteRef = parseNoteReference(id);
  if (noteRef) {
    if (noteRef.scope === "company") return "Company note";
    if (noteRef.scope === "project") {
      const proj = projects.find((p) => entityIdOf(p) === noteRef.targetId);
      const projName = asString(proj?.name);
      return projName ? `Project note: ${projName}` : `Project note (${noteRef.targetId})`;
    }
    const ag = agents.find((a) => entityIdOf(a) === noteRef.targetId);
    const agName = asString(ag?.name);
    return agName ? `Agent note: ${agName}` : `Agent note (${noteRef.targetId})`;
  }
  return undefined;
}
