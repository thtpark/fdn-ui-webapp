import type { IncomingMessage, ServerResponse } from "node:http";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const LOOPBACK_ADDRS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1", ""]);

export function extractHostname(hostHeader: string | undefined): string {
  if (!hostHeader) return "";
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end >= 0 ? trimmed.slice(0, end + 1) : "";
  }
  return trimmed.split(":")[0] ?? "";
}

export function isLoopbackAddress(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) return true;
  return LOOPBACK_ADDRS.has(remoteAddress);
}

export function isLoopbackHostHeader(hostHeader: string | undefined): boolean {
  return LOOPBACK_HOSTS.has(extractHostname(hostHeader));
}

export function isLoopbackOrigin(originHeader: string | undefined): boolean {
  if (!originHeader || originHeader === "null") return true;
  if (originHeader.startsWith("file://")) return true;
  try {
    const parsed = new URL(originHeader);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function verifyLoopbackRequest(req: IncomingMessage): { ok: boolean; reason?: string } {
  const remote = req.socket?.remoteAddress;
  if (!isLoopbackAddress(remote)) {
    return { ok: false, reason: `Non-loopback client address rejected: ${remote}` };
  }
  if (!isLoopbackHostHeader(req.headers.host)) {
    return { ok: false, reason: `Non-loopback Host header rejected: ${req.headers.host ?? ""}` };
  }
  if (req.headers.origin && !isLoopbackOrigin(req.headers.origin)) {
    return { ok: false, reason: `Non-loopback Origin rejected: ${req.headers.origin}` };
  }
  return { ok: true };
}

export function applyLoopbackHeaders(req: IncomingMessage, res: ServerResponse): void {
  const origin = req.headers.origin;
  if (origin && isLoopbackOrigin(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  }
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Referrer-Policy", "no-referrer");
}
