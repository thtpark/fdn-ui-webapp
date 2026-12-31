// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FoundationLocalServer } from "../server/appServer";
import { PreviewCLIAdapter } from "../server/cliClient";
import { PrivateStore } from "../server/privateStore";
import { PreviewCLIEngine } from "../shared/previewData";
import type { CLIResponse, IdentityBinding, ReadQuery } from "../shared/types";

const dirs: string[] = [];
function temp() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fdn-history-cache-"));
  dirs.push(root);
  return root;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const binding: IdentityBinding = { instance_id: "foundation", agent_id: "agent", device_id: "device", generation: 2 };
const query: ReadQuery = { kind: "serverHistory", view: "releases", limit: 2 };
const page = new PreviewCLIEngine().query(query).data;

describe("Version history cache", () => {
  it("binds exact pages to the instance, agent, device and generation across restarts", () => {
    const root = temp();
    new PrivateStore({ root }).saveHistory(binding, query, page, 123);
    const store = new PrivateStore({ root });
    expect(store.cachedHistory(binding, query)).toMatchObject({ data: page, historyCachedAt: 123 });
    for (const change of [{ instance_id: "other" }, { agent_id: "other" }, { device_id: "other" }, { generation: 3 }]) {
      expect(store.cachedHistory({ ...binding, ...change }, query)).toBeUndefined();
    }
    for (const change of [{ kind: "foundationHistory" }, { limit: 4 }, { cursor: "h1.2" }, { view: "impact" },
      { start: "0.3.82" }, { end: "0.3.83" }, { search: "0.3" }]) {
      expect(store.cachedHistory(binding, { ...query, ...change } as ReadQuery)).toBeUndefined();
    }
    store.saveHistory(binding, query, page, 111);
    expect(store.cachedHistory(binding, query)?.historyCachedAt).toBe(123);
    store.saveHistory(binding, query, { entries: [] }, 132);
    expect(store.cachedHistory(binding, query)?.historyCachedAt).toBe(123);
  });

  it("evicts old pages, bounds disk use and ignores malformed files", () => {
    const root = temp();
    const store = new PrivateStore({ root });
    for (let i = 1; i <= 40; i++) {
      store.saveHistory({ ...binding, generation: i }, query, page, 1000 + i);
    }
    const dir = path.join(root, "history");
    expect(fs.readdirSync(dir)).toHaveLength(32);
    for (const file of fs.readdirSync(dir)) fs.writeFileSync(path.join(dir, file), "broken");
    expect(store.cachedHistory({ ...binding, generation: 40 }, query)).toBeUndefined();
  });

  it("serves stamped copies on temporary failures and never on access denial or disconnect", async () => {
    let code = "";
    class Adapter extends PreviewCLIAdapter {
      override async query(q: ReadQuery): Promise<CLIResponse> {
        if (code && q.kind === "serverHistory") throw { code, message: code, retryable: true };
        return super.query(q);
      }
    }
    const server = new FoundationLocalServer({ port: 0, storeRoot: temp(), createCliAdapter: () => new Adapter() });
    const local = await server.start();
    const read = () => fetch(local.url + "/api/query", { method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify(query) });
    try {
      await server.connect({});
      expect(await (await read()).json()).toMatchObject({ ok: true, response: { data: page } });
      code = "unavailable";
      expect(await (await read()).json()).toMatchObject({ ok: true, response: {
        data: page, historyCachedAt: expect.any(Number),
      } });
      code = "permission-denied";
      expect((await read()).status).toBe(403);
      await server.disconnect();
      code = "unavailable";
      expect((await read()).status).toBe(400);
    } finally {
      await server.stop();
    }
  });
});
