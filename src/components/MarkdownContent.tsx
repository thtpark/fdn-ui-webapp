import React, { useEffect, useRef, useSyncExternalStore } from "react";
import { tokenizeEntityReferences } from "@shared/entityReference";
import {
  buildActorScopeKey,
  fallbackLabelForReason,
  isValidSharedFileId,
  type InlineImageErrorReason,
} from "@shared/imagePreview";
import { useApp } from "../state/AppContext";
import { EntityLinkButton } from "./EntityLink";

const STANDALONE_IMAGE_RE = /^!\[([^\]]*)\]\(([^)]+)\)\s*$/;
const INLINE_FOUNDATION_IMAGE_SPLIT_RE = /(!\[[^\]]*\]\(foundation-file:\/\/[^)]+\))/g;
const INLINE_FOUNDATION_IMAGE_EXACT_RE = /^!\[([^\]]*)\]\(foundation-file:\/\/([^)]+)\)$/;

const SharedMarkdownImage: React.FC<{
  fileId: string;
  label: string;
  attachments?: string[];
}> = ({ fileId, label, attachments }) => {
  const { snapshot, navigate, sharedImagePreviews } = useApp();
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;

  useSyncExternalStore(
    sharedImagePreviews.subscribe,
    sharedImagePreviews.getVersion,
    sharedImagePreviews.getVersion,
  );

  const actorScopeKey = buildActorScopeKey(snapshot);
  const validFileId = isValidSharedFileId(fileId);
  const attachmentAllowed = !attachments || attachments.length === 0 || attachments.includes(fileId);
  const canFetch =
    validFileId && attachmentAllowed && snapshot.connected && actorScopeKey !== "disconnected";

  useEffect(() => {
    if (!canFetch) return;
    return sharedImagePreviews.acquire(snapshotRef.current, fileId);
  }, [canFetch, actorScopeKey, fileId, sharedImagePreviews]);

  let staticFallbackReason: InlineImageErrorReason | null = null;
  if (!validFileId) {
    staticFallbackReason = "invalid-reference";
  } else if (!attachmentAllowed) {
    staticFallbackReason = "unattached";
  } else if (!snapshot.connected || actorScopeKey === "disconnected") {
    staticFallbackReason = "disconnected";
  }

  const previewState =
    staticFallbackReason === null
      ? sharedImagePreviews.getState(actorScopeKey, fileId)
      : null;

  const isReady =
    staticFallbackReason === null &&
    previewState !== null &&
    previewState.status === "ready" &&
    previewState.scopeKey === actorScopeKey;

  const errorReason: InlineImageErrorReason | null =
    staticFallbackReason ??
    (previewState?.status === "error" ? previewState.reason : null);

  const isLoading = !isReady && errorReason === null;
  const previewStateAttr = isReady ? "ready" : isLoading ? "loading" : "fallback";

  return (
    <div
      data-testid="shared-markdown-image"
      data-file-id={validFileId ? fileId : ""}
      data-preview-state={previewStateAttr}
      style={{
        margin: "8px 0",
        border: "1px solid var(--border)",
        borderRadius: 10,
        overflow: "hidden",
        maxWidth: 460,
        background: "var(--bg-elevated)",
      }}
    >
      {isReady && previewState?.status === "ready" ? (
        <img
          src={previewState.objectUrl}
          alt={label}
          data-testid="shared-markdown-image-img"
          data-file-id={fileId}
          style={{
            display: "block",
            width: "100%",
            maxHeight: 360,
            objectFit: "contain",
            cursor: "pointer",
            background: "var(--bg-card)",
          }}
          onClick={() => navigate("files", { fileId })}
          onError={() =>
            sharedImagePreviews.markDecodeFailed(actorScopeKey, fileId, previewState.objectUrl)
          }
        />
      ) : isLoading ? (
        <div
          data-testid="shared-markdown-image-loading"
          style={{ padding: 12 }}
          className="small muted"
        >
          Loading image preview ({label})…
        </div>
      ) : (
        <div
          data-testid="shared-markdown-image-fallback"
          data-fallback-reason={errorReason ?? "error"}
          style={{ padding: 12 }}
          className="small muted"
        >
          File preview ({label}) · {fallbackLabelForReason(errorReason ?? "error")}
          {validFileId ? ` · ${fileId}` : ""}
        </div>
      )}
      <div className="row-between" style={{ padding: "6px 10px", fontSize: 12 }}>
        <span>{label}</span>
        {validFileId && (
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            onClick={() => navigate("files", { fileId })}
          >
            Inspect in Files
          </button>
        )}
      </div>
    </div>
  );
};

function renderInline(
  text: string,
  resolveAgentByName: (name: string) => ReturnType<ReturnType<typeof useApp>["resolveAgentByName"]>,
  keyPrefix: string,
  attachments?: string[],
): React.ReactNode[] {
  // Split inline code spans first so code is never rewritten into entity links or image embeds
  const parts = text.split(/(`[^`]+`)/g);
  const out: React.ReactNode[] = [];

  parts.forEach((part, idx) => {
    if (part.startsWith("`") && part.endsWith("`") && part.length >= 2) {
      out.push(
        <code key={`${keyPrefix}-c-${idx}`} className="inline-code">
          {part.slice(1, -1)}
        </code>,
      );
      return;
    }

    // Parse image syntax (authorized foundation-file:// only; non-Foundation never auto-fetched), bold/italic, & http(s) links
    const tokens = part.split(
      /(!\[[^\]]*\]\([^)]+\)|\*\*[^*]+\*\*|\*[^*]+\*|\[[^\]]+\]\(https?:\/\/[^)]+\))/g,
    );
    tokens.forEach((tok, tidx) => {
      const imgMatch = /^!\[([^\]]*)\]\(([^)]+)\)$/.exec(tok);
      if (imgMatch) {
        const altLabel = imgMatch[1] || "Attachment";
        const target = imgMatch[2].trim();
        if (target.startsWith("foundation-file://")) {
          const fileId = target.slice("foundation-file://".length).trim();
          out.push(
            <SharedMarkdownImage
              key={`${keyPrefix}-fi-${idx}-${tidx}`}
              fileId={fileId}
              label={altLabel}
              attachments={attachments}
            />,
          );
          return;
        }
        out.push(
          <span
            key={`${keyPrefix}-ni-${idx}-${tidx}`}
            data-testid="non-foundation-image-fallback"
            className="small muted"
          >
            [Image not loaded: {imgMatch[1] || "Image"}]
          </span>,
        );
        return;
      }
      if (tok.startsWith("**") && tok.endsWith("**")) {
        out.push(<strong key={`${keyPrefix}-b-${idx}-${tidx}`}>{tok.slice(2, -2)}</strong>);
        return;
      }
      if (tok.startsWith("*") && tok.endsWith("*") && tok.length > 2) {
        out.push(<em key={`${keyPrefix}-i-${idx}-${tidx}`}>{tok.slice(1, -1)}</em>);
        return;
      }
      const linkMatch = /^\[([^\]]+)\]\((https?:\/\/[^)]+)\)$/.exec(tok);
      if (linkMatch) {
        out.push(
          <a
            key={`${keyPrefix}-a-${idx}-${tidx}`}
            href={linkMatch[2]}
            target="_blank"
            rel="noopener noreferrer"
            style={{ color: "var(--accent)" }}
          >
            {linkMatch[1]}
          </a>,
        );
        return;
      }

      const segs = tokenizeEntityReferences(tok, resolveAgentByName);
      segs.forEach((seg, sidx) => {
        if (seg.type === "text") {
          out.push(<React.Fragment key={`${keyPrefix}-t-${idx}-${tidx}-${sidx}`}>{seg.value}</React.Fragment>);
        } else {
          out.push(
            <EntityLinkButton
              key={`${keyPrefix}-e-${idx}-${tidx}-${sidx}`}
              reference={seg.ref}
            />,
          );
        }
      });
    });
  });

  return out;
}

function lineContainsInlineFoundationImage(line: string): boolean {
  const parts = line.split(/(`[^`]+`)/g);
  for (const part of parts) {
    if (part.startsWith("`") && part.endsWith("`") && part.length >= 2) continue;
    if (/!\[[^\]]*\]\(foundation-file:\/\/[^)]+\)/.test(part)) return true;
  }
  return false;
}

function renderParagraphWithFoundationImages(
  line: string,
  resolveAgentByName: (name: string) => ReturnType<ReturnType<typeof useApp>["resolveAgentByName"]>,
  attachments: string[] | undefined,
  keyPrefix: string,
): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  const codeParts = line.split(/(`[^`]+`)/g);
  let textBuffer = "";
  let chunkIdx = 0;

  const flushText = () => {
    const trimmed = textBuffer;
    textBuffer = "";
    if (!trimmed.trim()) return;
    out.push(
      <p key={`${keyPrefix}-txt-${chunkIdx++}`} style={{ margin: "4px 0" }}>
        {renderInline(trimmed, resolveAgentByName, `${keyPrefix}-in-${chunkIdx}`)}
      </p>,
    );
  };

  for (const part of codeParts) {
    if (part.startsWith("`") && part.endsWith("`") && part.length >= 2) {
      textBuffer += part;
      continue;
    }
    const segs = part.split(INLINE_FOUNDATION_IMAGE_SPLIT_RE);
    for (const seg of segs) {
      const match = INLINE_FOUNDATION_IMAGE_EXACT_RE.exec(seg);
      if (match) {
        flushText();
        const label = match[1] || "Attachment";
        const fileId = match[2].trim();
        out.push(
          <SharedMarkdownImage
            key={`${keyPrefix}-img-${chunkIdx++}`}
            fileId={fileId}
            label={label}
            attachments={attachments}
          />,
        );
      } else {
        textBuffer += seg;
      }
    }
  }
  flushText();
  return out;
}

export const MarkdownContent: React.FC<{
  text: string;
  attachments?: string[];
}> = ({ text, attachments }) => {
  const { resolveAgentByName } = useApp();
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const blocks: React.ReactNode[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block
    if (line.trimStart().startsWith("```")) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trimStart().startsWith("```")) {
        codeLines.push(lines[i]);
        i++;
      }
      i++;
      blocks.push(
        <pre key={`code-${i}`} className="code-block" style={{ margin: "6px 0" }}>
          <code>{codeLines.join("\n")}</code>
        </pre>,
      );
      continue;
    }

    // Standalone image line
    const standaloneImg = STANDALONE_IMAGE_RE.exec(line.trim());
    if (standaloneImg) {
      const label = standaloneImg[1] || "Attachment";
      const target = standaloneImg[2].trim();
      if (target.startsWith("foundation-file://")) {
        const fileId = target.slice("foundation-file://".length);
        blocks.push(
          <SharedMarkdownImage
            key={`img-${i}`}
            fileId={fileId}
            label={label}
            attachments={attachments}
          />,
        );
      } else {
        blocks.push(
          <div
            key={`non-fdn-img-${i}`}
            data-testid="non-foundation-image-fallback"
            style={{
              margin: "8px 0",
              padding: "8px 12px",
              border: "1px solid var(--border)",
              borderRadius: 10,
              maxWidth: 460,
              background: "var(--bg-elevated)",
            }}
            className="small muted"
          >
            Image preview blocked ({label}) · Only authorized Foundation shared files render inline.
          </div>,
        );
      }
      i++;
      continue;
    }

    // Headings
    const headingMatch = /^(#{1,4})\s+(.*)$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const size = level === 1 ? 20 : level === 2 ? 17 : level === 3 ? 15 : 14;
      blocks.push(
        <div
          key={`h-${i}`}
          style={{ fontSize: size, fontWeight: 650, margin: "8px 0 4px" }}
        >
          {renderInline(headingMatch[2], resolveAgentByName, `h-${i}`, attachments)}
        </div>,
      );
      i++;
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,})$/.test(line.trim())) {
      blocks.push(
        <hr key={`hr-${i}`} style={{ border: "none", borderTop: "1px solid var(--border)", margin: "10px 0" }} />,
      );
      i++;
      continue;
    }

    // Unordered list
    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*]\s+/, ""));
        i++;
      }
      blocks.push(
        <ul key={`ul-${i}`} style={{ margin: "4px 0", paddingLeft: 20 }}>
          {items.map((item, idx) => (
            <li key={idx} style={{ marginBottom: 3 }}>
              {renderInline(item, resolveAgentByName, `ul-${i}-${idx}`, attachments)}
            </li>
          ))}
        </ul>,
      );
      continue;
    }

    // Blockquote
    if (line.trimStart().startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trimStart().startsWith(">")) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i++;
      }
      blocks.push(
        <blockquote
          key={`q-${i}`}
          style={{
            margin: "6px 0",
            padding: "4px 12px",
            borderLeft: "3px solid var(--accent)",
            color: "var(--text-secondary)",
          }}
        >
          {renderInline(quoteLines.join(" "), resolveAgentByName, `q-${i}`, attachments)}
        </blockquote>,
      );
      continue;
    }

    if (line.trim() === "") {
      i++;
      continue;
    }

    if (lineContainsInlineFoundationImage(line)) {
      blocks.push(
        ...renderParagraphWithFoundationImages(line, resolveAgentByName, attachments, `p-${i}`),
      );
      i++;
      continue;
    }

    blocks.push(
      <p key={`p-${i}`} style={{ margin: "4px 0" }}>
        {renderInline(line, resolveAgentByName, `p-${i}`)}
      </p>,
    );
    i++;
  }

  return <div style={{ wordBreak: "break-word" }}>{blocks}</div>;
};
