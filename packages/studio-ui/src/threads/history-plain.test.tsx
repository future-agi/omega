import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioCheckpointState, StudioHistoryPage } from "@omega/studio-protocol/client";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { ThreadHistoryDrawer } from "./ThreadHistoryDrawer.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
const connectionState = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1 }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => connectionState }));

function saved(id: string, runId: string, createdAt: string, superstep: number, completed: string[], phase: "after_superstep" | "finished" | "waiting" = "after_superstep"): StudioCheckpointState {
  return { runId, threadId: "t", checkpoint: { id, createdAt, superstep, phase, state: { count: superstep }, completedNodeIds: completed, scheduledNodeIds: [], nextNodeIds: [], matchedEdgeIds: [] } };
}
const recent = new Date(Date.now() - 5 * 60_000).toISOString();
const items = [
  saved("c3", "run-two-xyz", recent, 1, ["route"]),
  saved("c2", "run-one-abc", "2026-01-01T15:36:00Z", 1, ["route"]),
  saved("c1", "run-one-abc", "2026-01-01T15:35:00Z", 0, ["start"], "waiting")
];
const page: StudioHistoryPage = { order: "newest_first", items, before: null };
let host: ActionHost | undefined;
beforeEach(() => { connectionState.connection.call.mockImplementation((cb: (c: unknown) => unknown) => cb({ threadHistory: async () => page })); });
afterEach(() => { host?.unmount(); host = undefined; });
const mount = async () => {
  host = new ActionHost(() => <ThreadHistoryDrawer close={() => undefined} entryId="e" runId="run-two-xyz" run={undefined} threadId="t" focus={undefined} />);
  await host.settle();
};
const html = () => renderToStaticMarkup(<>{host!.tree}</>);

describe("plain-word thread history", () => {
  it("labels each row in one line by what it holds, with the time after it; the turn and how long ago are inside it", async () => {
    await mount();
    const rows = controls(host!.tree, "thread-history-checkpoint").map((row) => renderToStaticMarkup(row).split("</summary>")[0]!.replace(/<br\s*\/?>/g, "\n").replace(/<[^>]*>/g, "").split("\n"));
    for (const row of rows) expect(row).toHaveLength(1);
    expect(rows[0]![0]).toMatch(/^Step 1 of 1 · After Route · count: 1 · \d{1,2}:\d{2}\s?[AP]M$/);
    expect(rows[1]![0]).toMatch(/^Step 1 of 1 · After Route · count: 1 · \d{1,2}:\d{2}\s?[AP]M$/);
    expect(rows[2]![0]).toMatch(/^Step 1 of 1 · Waiting · count: 0 · \d{1,2}:\d{2}\s?[AP]M$/);
    const inside = renderToStaticMarkup(controls(host!.tree, "thread-history-checkpoint")[0]!).split("</summary>")[1]!;
    expect(inside).toContain("<dt>Turn</dt><dd>Turn 2</dd>");
    expect(inside).toMatch(/<dt>Saved at<\/dt><dd>.*\(5 min ago\)<\/dd>/);
  });
  it("has exact time on hover and relative time", async () => {
    await mount();
    expect(html()).toMatch(/<time[^>]*title="[^"]+"[^>]*>/);
    expect(html()).toContain("5 min ago");
  });
  it("groups rows by turn", async () => {
    await mount();
    expect(html().match(/aria-label="Turn \d"/g)).toEqual(['aria-label="Turn 2"', 'aria-label="Turn 1"']);
  });
  it("hides raw ids and jargon outside Details", async () => {
    await mount();
    const outside = html().replace(/<\/summary>.*?<\/details>/gs, "</summary></details>");
    expect(outside).not.toContain("run-one-abc");
    expect(outside).not.toContain("run-two-xyz");
    expect(outside).not.toMatch(/superstep/i);
    // The summary uses map step numbers, not engine step numbers.
    expect(outside).not.toMatch(/Step \d+(?! of \d)/);
    expect(html()).toContain("<details");
    expect(controls(host!.tree, "thread-history-copy-id")).toHaveLength(3);
  });
  it("says why Edit state is unavailable", async () => {
    await mount();
    expect(controls(host!.tree, "thread-history-edit-state")).toHaveLength(0);
    expect(controls(host!.tree, "thread-history-edit-reason").length).toBe(3);
  });
  it("reads the selection plainly", async () => {
    await mount();
    expect(html()).toContain("Pick 2 saved points to compare");
    click(host!, "thread-history-compare", 0);
    expect(html()).toContain("1 of 2 picked");
    expect(html()).not.toContain("selected");
    click(host!, "thread-history-compare", 1);
    expect(html()).toContain("2 of 2 picked");
  });
  it("opens the deep link when two are picked and docks the panel", async () => {
    const replace = vi.fn();
    vi.stubGlobal("window", { location: { hash: "#/e/e?run=run-two-xyz", pathname: "/", search: "" }, history: { replaceState: replace }, dispatchEvent: vi.fn() });
    try {
      await mount();
      click(host!, "thread-history-compare", 0); click(host!, "thread-history-compare", 1);
      await host!.settle();
      expect(replace).toHaveBeenCalled();
      expect(String(replace.mock.calls[0]![2])).toContain("cmp=");
    } finally { vi.unstubAllGlobals(); }
    expect(html()).toContain("thread-history-dock");
  });
});

describe("plain-word thread history: each row names the step it saved", () => {
  it("says only the nodes that step finished, not every node the run finished so far", async () => {
    const cumulative: StudioHistoryPage = { order: "newest_first", before: null, items: [
      saved("k3", "run-one-abc", "2026-01-01T15:36:02Z", 2, ["input", "route", "fast"]),
      saved("k2", "run-one-abc", "2026-01-01T15:36:01Z", 1, ["input", "route"]),
      saved("k1", "run-one-abc", "2026-01-01T15:36:00Z", 0, ["input"])
    ] };
    connectionState.connection.call.mockImplementation((cb: (c: unknown) => unknown) => cb({ threadHistory: async () => cumulative }));
    await mount();
    const rows = controls(host!.tree, "thread-history-checkpoint").map((row) => renderToStaticMarkup(row).split("</summary>")[0]!.replace(/<[^>]*>/g, ""));
    expect(rows[0]).toMatch(/^Step 3 of 3 · After Fast · count: \d/);
    expect(rows[1]).toMatch(/^Step 2 of 3 · After Route · count: \d/);
    expect(rows[2]).toMatch(/^Step 1 of 3 · After Input · count: \d/);
    expect(rows.join(" ")).not.toContain("after Input, Route");
  });
});
