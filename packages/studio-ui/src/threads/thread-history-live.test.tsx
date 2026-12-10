import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioCheckpointState, StudioClient, StudioHistoryPage } from "@omega/studio-protocol/client";
import { ActionHost, click, controls, deferred } from "../presets/actions.test-helpers.js";
import { startingRun, type RunModel } from "../run/run-model.js";
import { ThreadHistoryDrawer } from "./ThreadHistoryDrawer.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
const connectionState = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1 }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => connectionState }));

function saved(id: string, runId = "shown-run"): StudioCheckpointState {
  return { runId, threadId: "thread-one", checkpoint: {
    id, createdAt: "2026-01-01T00:00:00Z", state: { id }, superstep: 0, phase: "after_superstep",
    completedNodeIds: [], scheduledNodeIds: [], nextNodeIds: [], matchedEdgeIds: []
  } };
}
const first = saved("first-checkpoint"), second = saved("second-checkpoint"), older = saved("older-checkpoint");
// A saved point of an earlier run: a read past a page's end that starts with it ends the page's turn there.
const other = saved("other-checkpoint", "other-run");
const page = (items: readonly StudioCheckpointState[] = [], before: string | null = null): StudioHistoryPage => ({ order: "newest_first", items, before });
function connect() {
  const read: StudioClient["threadHistory"] = async () => page();
  const api = { threadHistory: vi.fn(read) };
  connectionState.connection.call.mockImplementation((callback: (client: Pick<StudioClient, "threadHistory">) => Promise<StudioHistoryPage>) => callback(api));
  return api;
}
let host: ActionHost | undefined;
let shown: RunModel | undefined;
function mount() {
  host = new ActionHost(() => <ThreadHistoryDrawer close={() => undefined} entryId="entry" runId="route-run" run={shown} threadId="thread-one" focus={undefined} />);
}
function update(change: Partial<RunModel>) {
  shown = { ...shown!, ...change }; host!.render();
}
const html = () => renderToStaticMarkup(<>{host!.tree}</>);
const rows = () => controls(host!.tree, "thread-history-checkpoint").map((row) => renderToStaticMarkup(row));
beforeEach(() => { vi.clearAllMocks(); connectionState.epoch = 1; shown = { ...startingRun("shown-run"), status: "running" }; });
afterEach(() => { host?.unmount(); host = undefined; });

describe("thread history follows the shown run", () => {
  it("replaces an empty newest page when the shown run saves its first checkpoint", async () => {
    const api = connect();
    api.threadHistory.mockResolvedValueOnce(page()).mockResolvedValueOnce(page([first]));
    mount(); await host!.settle();
    expect(html()).toContain("No saved checkpoints on this thread yet.");
    update({ checkpoints: [first.checkpoint] }); await host!.settle();
    expect(api.threadHistory).toHaveBeenCalledTimes(2);
    expect(api.threadHistory).toHaveBeenLastCalledWith("thread-one", { limit: 20 });
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toContain("first-checkpoint");
    expect(html()).not.toContain("No saved checkpoints");
  });

  it.each(["succeeded", "failed", "cancelled", "paused"] as const)("re-reads newest when the shown run becomes %s without another checkpoint", async (status) => {
    const api = connect();
    api.threadHistory.mockResolvedValueOnce(page()).mockResolvedValueOnce(page([first]));
    mount(); await host!.settle();
    update({ status }); await host!.settle();
    expect(api.threadHistory).toHaveBeenCalledTimes(2);
    expect(rows()[0]).toContain("first-checkpoint");
  });

  it("does not re-read for unrelated changes or equivalent checkpoint arrays", async () => {
    shown = { ...shown!, checkpoints: [first.checkpoint] };
    const api = connect(); mount(); await host!.settle();
    update({ checkpoints: [first.checkpoint], nodes: { worker: "running" }, replayed: true });
    await host!.settle(); host!.render(); await host!.settle();
    expect(api.threadHistory).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("keeps an older page stable while its read is pending: %s", async (pendingRead) => {
    const pending = deferred<StudioHistoryPage>(), api = connect();
    // The read past the first page's end is kept as the older page, which then reads past its own end.
    api.threadHistory.mockResolvedValueOnce(page([first], first.checkpoint.id)).mockResolvedValueOnce(page([other], other.checkpoint.id))
      .mockReturnValueOnce(pending.promise).mockResolvedValueOnce(page([second, first]));
    mount(); await host!.settle(); click(host!, "thread-history-older");
    if (!pendingRead) { pending.resolve(page([])); await host!.settle(); }
    update({ checkpoints: [first.checkpoint] }); await host!.settle();
    update({ status: "succeeded", checkpoints: [first.checkpoint, second.checkpoint] }); await host!.settle();
    expect(api.threadHistory).toHaveBeenCalledTimes(3);
    if (pendingRead) { pending.resolve(page([])); await host!.settle(); }
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toContain("other-checkpoint");
    click(host!, "thread-history-newest"); await host!.settle();
    expect(api.threadHistory).toHaveBeenCalledTimes(4);
    expect(api.threadHistory).toHaveBeenLastCalledWith("thread-one", { limit: 20 });
    expect(rows()).toHaveLength(2);
    expect(rows()[0]).toContain("second-checkpoint");
  });

  it.each(["page", "error"] as const)("drops an outdated newest %s after a more recent refresh", async (result) => {
    const stale = deferred<StudioHistoryPage>(), latest = deferred<StudioHistoryPage>(), api = connect();
    api.threadHistory.mockResolvedValueOnce(page()).mockReturnValueOnce(stale.promise).mockReturnValueOnce(latest.promise);
    mount(); await host!.settle();
    update({ checkpoints: [first.checkpoint] });
    update({ checkpoints: [first.checkpoint, second.checkpoint], status: "succeeded" });
    expect(api.threadHistory).toHaveBeenCalledTimes(3);
    expect(html()).toContain("No saved checkpoints on this thread yet.");
    latest.resolve(page([second])); await host!.settle();
    if (result === "page") stale.resolve(page([first])); else stale.reject(new Error("outdated read"));
    await host!.settle();
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toContain("second-checkpoint");
    expect(html()).not.toContain("first-checkpoint");
    expect(html()).not.toContain('role="alert"');
  });

  it("drops the pending initial empty page after the first checkpoint refresh", async () => {
    const stale = deferred<StudioHistoryPage>(), api = connect();
    api.threadHistory.mockReturnValueOnce(stale.promise).mockResolvedValueOnce(page([first]));
    mount(); update({ checkpoints: [first.checkpoint] }); await host!.settle();
    expect(api.threadHistory).toHaveBeenCalledTimes(2);
    stale.resolve(page()); await host!.settle();
    expect(rows()[0]).toContain("first-checkpoint");
    expect(html()).not.toContain("No saved checkpoints");
  });

  it.each(["checkpoints", "status"] as const)("does not read inherited %s while watching the shown run", async (field) => {
    Reflect.deleteProperty(shown!, field);
    Object.setPrototypeOf(shown!, Object.defineProperty({}, field, { get() { throw new Error(`Inherited ${field} must not be read`); } }));
    const api = connect(); mount(); await host!.settle();
    host!.render(); await host!.settle();
    expect(api.threadHistory).toHaveBeenCalledTimes(1);
    expect(html()).toContain("No saved checkpoints");
    update(field === "checkpoints" ? { checkpoints: [first.checkpoint] } : { status: "succeeded" });
    await host!.settle();
    expect(api.threadHistory).toHaveBeenCalledTimes(2);
  });

  it("refreshes a kept tied position when checkpoints arrive on the newest page", async () => {
    const api = connect();
    api.threadHistory.mockResolvedValueOnce(page([first, older])).mockResolvedValueOnce(page([saved("newest"), second, first, older]));
    mount(); await host!.settle(); click(host!, "thread-history-compare", 1);
    update({ checkpoints: [second.checkpoint] }); await host!.settle();
    expect(api.threadHistory).toHaveBeenCalledTimes(2);
    click(host!, "thread-history-compare", 2);
    const endpoint = (side: string) => renderToStaticMarkup(<>{controls(host!.tree, `history-compare-${side}`)}</>);
    expect(endpoint("from")).toContain("older-checkpoint");
    expect(endpoint("to")).toContain("first-checkpoint");
    click(host!, "history-compare-swap");
    expect(endpoint("from")).toContain("first-checkpoint");
    expect(endpoint("to")).toContain("older-checkpoint");
    expect(api.threadHistory).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])("preserves tied endpoint order as one then both leave the newest page, swapped: %s", async (swapped) => {
    const initial = [...Array.from({ length: 18 }, (_, index) => saved(`existing-${index}`)), first, older];
    const arrivals = [saved("arrival-one"), saved("arrival-two")];
    const api = connect();
    api.threadHistory.mockResolvedValueOnce(page(initial));
    mount(); await host!.settle();
    click(host!, "thread-history-compare", 18); click(host!, "thread-history-compare", 19);
    if (swapped) click(host!, "history-compare-swap");
    const endpoint = (side: string) => renderToStaticMarkup(<>{controls(host!.tree, `history-compare-${side}`)}</>);
    // Both present, only the newer present, then both absent (including a repeated refresh).
    for (const count of [0, 1, 2, 2]) {
      api.threadHistory.mockResolvedValueOnce(page([...arrivals.slice(0, count), ...initial].slice(0, 20)));
      update({ checkpoints: [...shown!.checkpoints, saved(`signal-${shown!.checkpoints.length}`).checkpoint] });
      await host!.settle();
      expect(endpoint("from")).toContain(swapped ? "first-checkpoint" : "older-checkpoint");
      expect(endpoint("to")).toContain(swapped ? "older-checkpoint" : "first-checkpoint");
      expect(controls(host!.tree, "thread-history-compare").map((button) => renderToStaticMarkup(button).includes('aria-pressed="true"')))
        .toEqual(Array.from({ length: 20 }, (_, index) => index >= 18 + count));
    }
    click(host!, "history-compare-swap");
    expect(endpoint("from")).toContain(swapped ? "older-checkpoint" : "first-checkpoint");
    expect(endpoint("to")).toContain(swapped ? "first-checkpoint" : "older-checkpoint");
    expect(api.threadHistory).toHaveBeenCalledTimes(5);
  });

  it.each(["checkpoint", "status"] as const)("keeps the displayed rows and controls while a %s refresh is pending", async (signal) => {
    const pending = deferred<StudioHistoryPage>(), api = connect();
    api.threadHistory.mockResolvedValueOnce(page([first], first.checkpoint.id)).mockResolvedValueOnce(page([other]))
      .mockReturnValueOnce(pending.promise).mockResolvedValueOnce(page([other]));
    mount(); await host!.settle(); click(host!, "thread-history-compare");
    const displayed = rows();
    update(signal === "checkpoint" ? { checkpoints: [first.checkpoint] } : { status: "succeeded" });
    expect(api.threadHistory).toHaveBeenCalledTimes(3);
    expect(rows()).toEqual(displayed);
    expect(controls(host!.tree, "thread-history-older")).toHaveLength(1);
    expect(renderToStaticMarkup(controls(host!.tree, "thread-history-compare")[0]!)).toContain('aria-pressed="true"');
    expect(html()).not.toContain("Loading thread history");
    pending.resolve(page([second, first], first.checkpoint.id)); await host!.settle();
    expect(rows()).toHaveLength(2);
    // The same point; its "Step N of M" follows what is known of the run's saved points.
    const unnumbered = (row: string | undefined) => row?.replace(/Step \d+ of \d+ · /g, "");
    expect(unnumbered(rows()[1])).toEqual(unnumbered(displayed[0]));
    expect(renderToStaticMarkup(controls(host!.tree, "thread-history-compare")[1]!)).toContain('aria-pressed="true"');
  });

  it("numbers the two points in newest-first order after a live refresh", async () => {
    const pending = deferred<StudioHistoryPage>(), api = connect();
    api.threadHistory.mockResolvedValueOnce(page([first], first.checkpoint.id)).mockResolvedValueOnce(page([other]))
      .mockReturnValueOnce(pending.promise).mockResolvedValueOnce(page([other]));
    mount(); await host!.settle(); click(host!, "thread-history-compare");

    const steps = () => rows().map((row) => [...row.matchAll(/<span class="history-point-title">(Step \d+ of \d+) · /g)].map(([, step]) => step));
    const displayed = rows();
    expect(steps()).toEqual([["Step 1 of 1"]]);
    update({ checkpoints: [first.checkpoint, second.checkpoint] });
    expect(rows()).toEqual(displayed);

    pending.resolve(page([second, first], first.checkpoint.id)); await host!.settle();
    expect(steps()).toEqual([["Step 2 of 2"], ["Step 1 of 2"]]);
    expect(rows()[0]).toContain("second-checkpoint");
    expect(rows()[1]).toBe(displayed[0]!.replaceAll("Step 1 of 1 · ", "Step 1 of 2 · "));
  });

  it.each(["cursor", "epoch", "connection"] as const)("hides the displayed page on a %s change during a pending refresh", async (target) => {
    const stale = deferred<StudioHistoryPage>(), latest = deferred<StudioHistoryPage>(), api = connect();
    api.threadHistory.mockResolvedValueOnce(page([first], first.checkpoint.id)).mockResolvedValueOnce(page([other], other.checkpoint.id))
      .mockReturnValueOnce(stale.promise).mockReturnValueOnce(latest.promise);
    mount(); await host!.settle();
    // Capture the navigation callback while the current page is displayed.
    const navigate = controls(host!.tree, "thread-history-older")[0]!.props.onClick!;
    update({ checkpoints: [first.checkpoint] });
    if (target === "cursor") navigate();
    if (target === "epoch") connectionState.epoch++;
    if (target === "connection") connectionState.connection = { call: vi.fn(connectionState.connection.call.getMockImplementation()) };
    host!.render();
    expect(rows()).toHaveLength(0);
    expect(html()).toContain("Loading thread history");
    stale.resolve(page([second, first])); await host!.settle();
    expect(rows()).toHaveLength(0);
    latest.resolve(page([older])); await host!.settle();
    expect(rows()).toHaveLength(1);
    // Older shows the kept page, whose read past its end found another run; a new connection reads Newest again.
    expect(rows()[0]).toContain(target === "cursor" ? "other-checkpoint" : "older-checkpoint");
    expect(api.threadHistory).toHaveBeenCalledTimes(4);
  });

  it("starts following a shown run that arrives after the drawer opened", async () => {
    shown = undefined;
    const api = connect(); mount(); await host!.settle();
    shown = { ...startingRun("shown-run"), status: "running", checkpoints: [first.checkpoint] };
    host!.render(); await host!.settle();
    expect(api.threadHistory).toHaveBeenCalledTimes(2);
  });
});
