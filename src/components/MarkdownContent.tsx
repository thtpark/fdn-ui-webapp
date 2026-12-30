import React from "react";
import { parseEntityUrl, tokenizeEntityReferences } from "@shared/entityReference";
import { asString } from "@shared/types";
import { useApp } from "../state/AppContext";
import { EntityLinkButton } from "./EntityLink";

function renderEntityTokens(
  text: string,
  resolveAgentByName: (name: string) => ReturnType<ReturnType<typeof useApp>["resolveAgentByName"]>,
  keyPrefix: string,
): React.ReactNode[] {
  const segs = tokenizeEntityReferences(text, resolveAgentByName);
  return segs.map((seg, sidx) =>
    seg.type === "text" ? (
      <React.Fragment key={`${keyPrefix}-t-${sidx}`}>{seg.value}</React.Fragment>
    ) : (
      <EntityLinkButton key={`${keyPrefix}-e-${sidx}`} reference={seg.ref} />
    ),
  );
}

function renderInline(
  text: string,
  resolveAgentByName: (name: string) => ReturnType<ReturnType<typeof useApp>["resolveAgentByName"]>,
  keyPrefix: string,
): React.ReactNode[] {
  // Split inline code spans first so code is never rewritten into entity links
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

    // Parse bold/italic, http(s) links, and foundation://entity links, then entity references inside text runs
    const tokens = part.split(
      /(\*\*[^*]+\*\*|\*[^*]+\*|\[[^\]]+\]\((?:https?:\/\/|foundation:\/\/entity\/)[^)]+\))/g,
    );
    tokens.forEach((tok, tidx) => {
      if (tok.startsWith("**") && tok.endsWith("**") && tok.length > 4) {
        out.push(
          <strong key={`${keyPrefix}-b-${idx}-${tidx}`}>
            {renderEntityTokens(tok.slice(2, -2), resolveAgentByName, `${keyPrefix}-b-${idx}-${tidx}`)}
          </strong>,
        );
        return;
      }
      if (tok.startsWith("*") && tok.endsWith("*") && tok.length > 2) {
        out.push(
          <em key={`${keyPrefix}-i-${idx}-${tidx}`}>
            {renderEntityTokens(tok.slice(1, -1), resolveAgentByName, `${keyPrefix}-i-${idx}-${tidx}`)}
          </em>,
        );
        return;
      }
      const entityLinkMatch = /^\[([^\]]+)\]\((foundation:\/\/entity\/[^)]+)\)$/.exec(tok);
      if (entityLinkMatch) {
        const ref = parseEntityUrl(entityLinkMatch[2]);
        if (ref) {
          out.push(
            <EntityLinkButton
              key={`${keyPrefix}-el-${idx}-${tidx}`}
              reference={ref}
              label={entityLinkMatch[1]}
            />,
          );
        } else {
          out.push(<React.Fragment key={`${keyPrefix}-et-${idx}-${tidx}`}>{tok}</React.Fragment>);
        }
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

      out.push(
        ...renderEntityTokens(tok, resolveAgentByName, `${keyPrefix}-r-${idx}-${tidx}`),
      );
    });
  });

  return out;
}

export const MarkdownContent: React.FC<{
  text: string;
  attachments?: string[];
}> = ({ text, attachments }) => {
  const { resolveAgentByName, files, navigate } = useApp();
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

    // Verified foundation-file:// inline image embed
    const imgMatch = /^!\[([^\]]*)\]\(foundation-file:\/\/([^)]+)\)\s*$/.exec(line.trim());
    if (imgMatch) {
      const label = imgMatch[1] || "Attachment";
      const fileId = imgMatch[2];
      const allowed = !attachments || attachments.length === 0 || attachments.includes(fileId);
      const fileObj = files.find((f) => asString(f.id) === fileId);
      const previewUrl = asString(fileObj?.preview_url);
      blocks.push(
        <div
          key={`img-${i}`}
          style={{
            margin: "8px 0",
            border: "1px solid var(--border)",
            borderRadius: 10,
            overflow: "hidden",
            maxWidth: 460,
            background: "var(--bg-elevated)",
          }}
        >
          {allowed && previewUrl ? (
            <img
              src={previewUrl}
              alt={label}
              style={{ display: "block", width: "100%", height: "auto", cursor: "pointer" }}
              onClick={() => navigate("files", { fileId })}
            />
          ) : (
            <div style={{ padding: 12 }} className="small muted">
              File preview ({label}) · {fileId}
            </div>
          )}
          <div className="row-between" style={{ padding: "6px 10px", fontSize: 12 }}>
            <span>{label}</span>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => navigate("files", { fileId })}
            >
              Inspect in Files
            </button>
          </div>
        </div>,
      );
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
          {renderInline(headingMatch[2], resolveAgentByName, `h-${i}`)}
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
              {renderInline(item, resolveAgentByName, `ul-${i}-${idx}`)}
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
          {renderInline(quoteLines.join(" "), resolveAgentByName, `q-${i}`)}
        </blockquote>,
      );
      continue;
    }

    if (line.trim() === "") {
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
