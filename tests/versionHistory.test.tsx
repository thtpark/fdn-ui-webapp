import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildReadArguments, isSubscribableQuery } from "../shared/commands";
import { PreviewCLIEngine } from "../shared/previewData";
import type { ReadQuery, ResourceState } from "../shared/types";
import { historyPage, type HistoryPage } from "../shared/versionHistory";
import { VersionHistory } from "../src/components/VersionHistory";

afterEach(cleanup);
const preview = new PreviewCLIEngine();
function mockPage(query: ReadQuery): ResourceState {
  return { loading: false, warnings: [], value: preview.query(query).data };
}
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const field = (name: string) => screen.getByRole("combobox", { name });
const enter = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });

describe("Foundation history", () => {
  it("always requests bounded read-only pages and excludes them from subscriptions", () => {
    expect(buildReadArguments({ kind: "foundationHistory" }))
      .toEqual(["history", "--view", "releases", "--limit", "50"]);
    expect(buildReadArguments({ kind: "serverHistory", start: "v0.3.96-dev", end: "0.3.98",
      view: "impact", limit: 10, cursor: "h1.old" }))
      .toEqual(["history", "--server", "--from", "0.3.96", "--to", "0.3.98",
        "--view", "impact", "--limit", "10", "--cursor", "h1.old"]);
    expect(buildReadArguments({ kind: "serverHistory", search: "v0.3.", limit: 8 }).slice(-4))
      .toEqual(["--limit", "8", "--search", "0.3."]);
    expect(isSubscribableQuery("serverHistory")).toBe(false);
    expect(isSubscribableQuery("foundationHistory")).toBe(false);
    for (const invalid of [
      ...["--server", "0.3.094", "0.3.96\n", "0.3.96 --config", "0.3"].map((start) => ({ start })),
      { limit: 101 }, { limit: 2.5 }, { cursor: "a".repeat(513) }, { cursor: "a\nb" },
      { view: "--help" }, { search: "0.3.1.2" }, { search: "--server" },
    ]) {
      expect(() => buildReadArguments({ kind: "foundationHistory", ...invalid } as ReadQuery)).toThrow();
    }
  });

  it("validates range, view, page size and descending order and rejects a repeated cursor", () => {
    const query: ReadQuery = { kind: "serverHistory", limit: 2 };
    const page = historyPage(mockPage(query).value, query);
    expect(page.total).toEqual(3);
    expect(page.next_cursor).toBe("h1.2");
    expect(page.entries[0].migrations).toHaveLength(1);
    const next = { ...query, cursor: page.next_cursor };
    expect(historyPage(mockPage(next).value, next).entries[0].version).toBe("0.3.82");
    expect(() => historyPage(page, next)).toThrow();
    expect(() => historyPage(page, { ...query, limit: 1 })).toThrow();
    expect(() => historyPage(page, { ...query, view: "overview" })).toThrow();
    expect(() => historyPage(page, { ...query, end: "0.3.83" })).toThrow();
    expect(() => historyPage({ ...page, entries: [...page.entries].reverse() }, query)).toThrow();
  });

  it("renders just 50 of 100,000 releases, paging in both directions without loading the catalog", async () => {
    const read = vi.fn(async (query: ReadQuery): Promise<ResourceState> => {
      const offset = query.cursor ? 50 : 0;
      const report: HistoryPage = {
        from: "", to: "1.0.99999", latest: "1.0.99999", earliest: "1.0.0",
        summary: "Foundation changes", total: 100000, view: "releases", partial: false,
        entries: Array.from({ length: 50 }, (_, i) => ({
          version: "1.0." + (99999 - offset - i), status: "published", summary: "Details",
        })),
        next_cursor: "h1." + (offset + 50),
      };
      return { loading: false, warnings: [], value: report };
    });
    render(<VersionHistory loadResource={read} />);
    expect(read).not.toHaveBeenCalled();
    click("Version history");
    await screen.findByText("1.0.99999");
    expect(screen.getAllByRole("article")).toHaveLength(50);
    expect(document.querySelectorAll("option")).toHaveLength(0);
    click("Older");
    await screen.findByText("1.0.99949");
    expect(screen.getAllByRole("article")).toHaveLength(50);
    expect(screen.queryByText("1.0.99999")).toBeNull();
    click("Newer");
    await screen.findByText("1.0.99999");
    expect(read.mock.calls.map(([q]) => q.cursor)).toEqual([undefined, "h1.50", undefined]);
    expect(read.mock.calls.every(([q]) => q.limit === 50 && q.kind === "serverHistory")).toBe(true);
  });

  it("searches prefixes after typing, compares versions and switches perspectives", async () => {
    const read = vi.fn(async (q: ReadQuery) => mockPage(q));
    render(<VersionHistory loadResource={read} />);
    click("Version history");
    await screen.findByText("Foundation server");
    expect(screen.getAllByRole("article")).toHaveLength(3);
    fireEvent.focus(field("After"));
    enter("After", "0.3.");
    await waitFor(() => expect(document.querySelectorAll("option")).toHaveLength(3));
    expect(read).toHaveBeenCalledWith({ kind: "serverHistory", view: "releases", search: "0.3.", limit: 8 });
    fireEvent.blur(field("After"));
    enter("After", "0.3.82");
    enter("Through", "0.3.84");
    click("Compare");
    await screen.findByText("Foundation server");
    await waitFor(() => expect(screen.getAllByRole("article")).toHaveLength(2));
    click("Overview");
    await screen.findByText("milestone");
    click("Upgrade impact");
    await screen.findByText("Upgrade guidance");
    expect(screen.getAllByRole("article")).toHaveLength(1);
    expect(read.mock.calls.at(-1)?.[0]).toMatchObject({ view: "impact", start: "0.3.82", end: "0.3.84" });
    enter("Through", "0.3.81");
    click("Compare");
    expect(screen.getByRole("alert").textContent).toContain("ending version");
    enter("Through", "0.3.82");
    click("Compare");
    await screen.findByText("No changes between identical versions.");
    expect(screen.queryByRole("article")).toBeNull();
  });

  it("never lets a late response overwrite a newer selection", async () => {
    let finish!: (v: ResourceState) => void;
    const read = vi.fn((q: ReadQuery) => q.view === "releases"
      ? new Promise<ResourceState>((resolve) => { finish = resolve; })
      : Promise.resolve(mockPage(q)));
    render(<VersionHistory loadResource={read} />);
    click("Version history");
    click("Overview");
    await screen.findByText("milestone");
    await act(async () => finish(mockPage({ kind: "serverHistory" })));
    expect(screen.getByText("milestone")).toBeVisible();
    expect(screen.getAllByRole("article")).toHaveLength(1);
  });

  it("distinguishes cached and bundled pages and keeps an invalid comparison on its original source", async () => {
    const read = vi.fn(async (q: ReadQuery): Promise<ResourceState> => ({
      ...mockPage(q), historyCachedAt: 123456789,
    }));
    render(<VersionHistory loadResource={read} />);
    click("Version history");
    await screen.findByText(/Saved server page/);
    read.mockResolvedValue({ loading: false, warnings: [], failure: "Invalid version", failureCode: "invalid" });
    enter("After", "0.3.37");
    click("Compare");
    await screen.findByText("Invalid version");
    expect(read).toHaveBeenCalledTimes(2);
    read.mockImplementation(async (q) => ({ ...mockPage(q), failure: q.kind === "serverHistory" ? "unsupported" : undefined }));
    click("Reset range");
    click("Reload version history");
    expect(await screen.findByText("Local CLI")).toBeVisible();
    expect(screen.getByText(/Recent history only/)).toBeVisible();
    read.mockRejectedValue(new Error("unavailable"));
    click("Reload version history");
    expect(await screen.findByText(/Version history is unavailable/)).toBeVisible();
    expect(screen.queryByRole("article")).toBeNull();
  });
});
