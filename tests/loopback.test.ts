// @vitest-environment node
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  isLoopbackAddress,
  isLoopbackHostHeader,
  isLoopbackOrigin,
} from "../server/loopback";
import { FoundationLocalServer } from "../server/appServer";

describe("Localhost-only enforcement", () => {
  let server: FoundationLocalServer;
  let storeRoot = "";
  let port = 0;

  beforeAll(async () => {
    storeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "fdn-loopback-store-"));
    server = new FoundationLocalServer({ port: 0, initialPreview: true, storeRoot });
    const bound = await server.start();
    port = bound.port;
    expect(bound.host).toBe("127.0.0.1");
    if (process.env.XDG_DATA_HOME) {
      expect(fs.existsSync(path.join(process.env.XDG_DATA_HOME, "foundation-ui"))).toBe(false);
    }
  });

  afterAll(async () => {
    try {
      await server?.stop();
    } finally {
      if (storeRoot) {
        fs.rmSync(storeRoot, { recursive: true, force: true });
      }
    }
  });

  it("validates loopback addresses, hosts, and origins strictly", () => {
    expect(isLoopbackAddress("127.0.0.1")).toBe(true);
    expect(isLoopbackAddress("::1")).toBe(true);
    expect(isLoopbackAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackAddress("192.168.1.42")).toBe(false);
    expect(isLoopbackAddress("10.0.0.5")).toBe(false);

    expect(isLoopbackHostHeader("127.0.0.1:4177")).toBe(true);
    expect(isLoopbackHostHeader("localhost:5173")).toBe(true);
    expect(isLoopbackHostHeader("[::1]:4177")).toBe(true);
    expect(isLoopbackHostHeader("evil.example.com:4177")).toBe(false);
    expect(isLoopbackHostHeader("192.168.1.10:4177")).toBe(false);

    expect(isLoopbackOrigin("http://127.0.0.1:5173")).toBe(true);
    expect(isLoopbackOrigin("http://localhost:4177")).toBe(true);
    expect(isLoopbackOrigin("file://")).toBe(true);
    expect(isLoopbackOrigin("https://evil.example.com")).toBe(false);
    expect(isLoopbackOrigin("http://192.168.1.50:5173")).toBe(false);
  });

  it("accepts requests with localhost Host header", async () => {
    const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port, path: "/api/health", headers: { Host: `127.0.0.1:${port}` } },
        (r) => {
          let body = "";
          r.on("data", (c) => (body += c));
          r.on("end", () => resolve({ status: r.statusCode ?? 0, body }));
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).localhost_only).toBe(true);
  });

  it("rejects spoofed non-loopback Host headers with 403", async () => {
    const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          path: "/api/health",
          headers: { Host: "attacker.example.com:4177" },
        },
        (r) => {
          let body = "";
          r.on("data", (c) => (body += c));
          r.on("end", () => resolve({ status: r.statusCode ?? 0, body }));
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(res.status).toBe(403);
    expect(res.body).toContain("localhost");
  });

  it("rejects non-loopback Origin headers with 403", async () => {
    const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          path: "/api/health",
          headers: {
            Host: `127.0.0.1:${port}`,
            Origin: "https://remote-site.example.com",
          },
        },
        (r) => {
          let body = "";
          r.on("data", (c) => (body += c));
          r.on("end", () => resolve({ status: r.statusCode ?? 0, body }));
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(res.status).toBe(403);
  });
});
