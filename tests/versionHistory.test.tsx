import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildReadArguments, isSubscribableQuery } from "../shared/commands";
import { PreviewCLIEngine } from "../shared/previewData";
import type { ReadQuery, ResourceState } from "../shared/types";
import { historyEntries, historyRange, type HistoryEntry } from "../shared/versionHistory";
import { VersionHistory } from "../src/components/VersionHistory";

afterEach(cleanup);

describe("Foundation history", () => {
  it("builds bounded read-only commands and excludes them from subscriptions", () => {
    expect(buildReadArguments({ kind: "foundationHistory" })).toEqual(["history"]);
    expect(buildReadArguments({ kind: "serverHistory", start: "v0.3.96-dev", end: "0.3.98" }))
      .toEqual(["history", "--server", "--from", "0.3.96", "--to", "0.3.98"]);
    expect(isSubscribableQuery("serverHistory")).toBe(false);
    expect(isSubscribableQuery("foundationHistory")).toBe(false);
    for (const start of ["--server", "0.3.094", "0.3.96\n", "0.3.96 --config", "0.3"]) {
      expect(() => buildReadArguments({ kind: "foundationHistory", start })).toThrow();
    }
  });

  it("keeps earlier builds and migration notes in the release that included them", () => {
    const entries: HistoryEntry[] = [
      { version: "0.3.96", status: "tagged", summary: "Offline work" },
      { version: "0.3.97", status: "unpublished", summary: "Local readers" },
      { version: "0.3.98", status: "published", summary: "Owners", migrations: ["SQL18"] },
    ];
    const report = { from: "", to: "0.3.98", entries };
    expect(historyRange(historyEntries(report), "0.3.96", "0.3.98")).toEqual(entries.slice(1));
    expect(historyRange(entries, "0.3.97", "0.3.97")).toEqual([]);
    expect(() => historyRange(entries, "0.3.98", "0.3.96")).toThrow();
    expect(() => historyEntries({ ...report, entries: [...entries, entries[2]] })).toThrow();
    expect(() => historyEntries({ ...report, to: "0.3.99" })).toThrow();
  });

  it("queries only when opened and compares versions without repeat calls", async () => {
    const preview = new PreviewCLIEngine();
    const read = vi.fn(async (query: ReadQuery) => ({
      loading: false, warnings: [], value: preview.query(query).data,
    }));
    render(<VersionHistory loadResource={read} />);
    expect(read).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Version history" }));
    expect(await screen.findByText("Foundation server")).toBeVisible();
    expect(screen.getByText("Upgrade guidance")).toBeVisible();
    expect(screen.getAllByRole("article")).toHaveLength(1);
    fireEvent.change(screen.getByRole("combobox", { name: "After" }), { target: { value: "0.3.82" } });
    expect(screen.getAllByRole("article")).toHaveLength(2);
    fireEvent.change(screen.getByRole("combobox", { name: "Through" }), { target: { value: "0.3.82" } });
    expect(screen.getByText("No changes between identical versions.")).toBeVisible();
    expect(read.mock.calls).toEqual([[{ kind: "serverHistory" }]]);
  });

  it("labels local fallback and does not reuse failed or stale data on an old CLI", async () => {
    const preview = new PreviewCLIEngine();
    const read = vi.fn(async (query: ReadQuery): Promise<ResourceState> => ({
      loading: false, warnings: [], value: preview.query(query).data,
      failure: query.kind === "serverHistory" ? "unsupported" : undefined,
    }));
    render(<VersionHistory loadResource={read} />);
    fireEvent.click(screen.getByRole("button", { name: "Version history" }));
    expect(await screen.findByText("Local CLI")).toBeVisible();
    expect(read.mock.calls).toEqual([[{ kind: "serverHistory" }], [{ kind: "foundationHistory" }]]);
    read.mockRejectedValue(new Error("unavailable"));
    fireEvent.click(screen.getByRole("button", { name: "Reload version history" }));
    expect(await screen.findByText(/Version history is unavailable/)).toBeVisible();
    expect(screen.queryByRole("article")).toBeNull();
  });
});
