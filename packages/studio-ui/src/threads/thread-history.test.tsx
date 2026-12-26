import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioCheckpointState, StudioClient, StudioHistoryPage, StudioRunView } from "@omega/studio-protocol/client";
import { STUDIO_DRAWERS, STUDIO_MENU_ITEMS } from "../app/registry.js";
import { ActionHost, click, controls, deferred } from "../presets/actions.test-helpers.js";
import { runFromView, startingRun } from "../run/run-model.js";
import { runMenuItems } from "../run-options/RunMenu.js";
import { loadDrawer } from "../app/drawer-load.test-helpers.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
const connectionState = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1, gate: { kind: "ready" } }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => connectionState, useLive: () => true }));

function saved(id: string, runId: string, createdAt: string, superstep = 0): StudioCheckpointState {
  return { runId, threadId: "thread-one", checkpoint: {
    id, createdAt, superstep, phase: "after_superstep", state: { count: superstep + 1, nested: { text: "<value>" } },
    completedNodeIds: [], scheduledNodeIds: [], nextNodeIds: [], matchedEdgeIds: []
  } };
}
const newest = saved("checkpoint-new", "run-new", "2026-01-02T00:00:00Z", 2);
const earlier = saved("checkpoint-earlier", "run-earlier", "2026-01-01T00:00:00Z", 1);
const oldest = saved("checkpoint-oldest", "run-oldest", "2025-12-31T00:00:00Z");
const page = (items: readonly StudioCheckpointState[] = [newest, earlier], before: string | null = null): StudioHistoryPage => ({ order: "newest_first", items, before });
function model(threadId: string | null = "thread-one") {
  const view: StudioRunView = {
    id: "run-new", workflowId: "entry", traceId: "trace", entryId: "entry", threadId, status: "succeeded",
    createdAt: "2026-01-02T00:00:00Z", updatedAt: "2026-01-02T00:00:01Z", startedAt: "2026-01-02T00:00:00Z", endedAt: null,
    output: null, supersteps: 3, checkpoints: [], steps: []
  };
  return runFromView(view);
}
function connect() {
  const read: StudioClient["threadHistory"] = async () => page();
  const api = { threadHistory: vi.fn(read) };
  connectionState.connection.call.mockImplementation((callback: (client: Pick<StudioClient, "threadHistory">) => Promise<StudioHistoryPage>) => callback(api));
  return api;
}
let host: ActionHost | undefined;
let threadId: string | undefined;
let selected: ReturnType<typeof model>;
const close = vi.fn();
function menuItem() {
  const item = STUDIO_MENU_ITEMS.find((candidate) => candidate.id === "thread-history");
  expect(item, "Thread state history must be registered").toBeDefined();
  return item!;
}
function mount() {
  const registration = STUDIO_DRAWERS.find((candidate) => candidate.id === "thread-history");
  expect(registration, "Thread state history drawer must be registered").toBeDefined();
  const Drawer = registration!.Drawer;
  host = new ActionHost(() => <Drawer close={close} entryId="entry" runId="run-new" run={selected} threadId={threadId} focus={undefined} />);
  return host;
}
const html = () => renderToStaticMarkup(<>{host!.tree}</>);
const rows = () => controls(host!.tree, "thread-history-checkpoint").map((row) => renderToStaticMarkup(row));
beforeAll(() => loadDrawer("thread-history"));
beforeEach(() => { vi.clearAllMocks(); connectionState.epoch = 1; threadId = "thread-one"; selected = model(); });
afterEach(() => { host?.unmount(); host = undefined; });

describe("thread history menu", () => {
  it("registers a view-only drawer action immediately after the checkpoint comparisons", () => {
    const item = menuItem(), openDrawer = vi.fn(), runAgain = vi.fn(), openRunOptions = vi.fn();
    expect(item.label).toBe("Thread state history");
    expect(item.viewOnly).toBe(true);
    expect(item.available(model())).toBe(true);
    expect(runMenuItems([item], true)).toEqual([item]);
    expect(STUDIO_MENU_ITEMS.findIndex((candidate) => candidate.id === "compare-run-checkpoints")).toBe(STUDIO_MENU_ITEMS.findIndex((candidate) => candidate.id === "compare-checkpoints") + 1);
    expect(STUDIO_MENU_ITEMS.indexOf(item)).toBe(STUDIO_MENU_ITEMS.findIndex((candidate) => candidate.id === "compare-run-checkpoints") + 1);
    item.select({ run: model(), openDrawer, runAgain, openRunOptions });
    expect(openDrawer).toHaveBeenCalledExactlyOnceWith("thread-history");
    expect(runAgain).not.toHaveBeenCalled();
    expect(openRunOptions).not.toHaveBeenCalled();
  });

  it("hides the action without an own nonempty thread id", () => {
    const item = menuItem();
    for (const run of [undefined, startingRun("streaming"), model(null), model("")]) expect(item.available(run)).toBe(false);
    const inherited = model();
    Reflect.deleteProperty(inherited.view!, "threadId");
    Object.setPrototypeOf(inherited.view!, { threadId: "inherited-thread" });
    expect(item.available(inherited)).toBe(false);
  });
});

describe("thread history drawer", () => {
  it("reads twenty checkpoints and renders two runs newest first with time, step, phase and JSON", async () => {
    const api = connect(); mount();
    expect(html()).toContain("Loading thread history");
    expect(html()).not.toContain("No saved checkpoints");
    await host!.settle();
    expect(api.threadHistory).toHaveBeenCalledExactlyOnceWith("thread-one", { limit: 20 });
    expect(html()).toContain('role="dialog"');
    expect(html()).toContain('aria-modal="true"');
    expect(html()).toContain('aria-label="Thread state history"');
    expect(rows()).toHaveLength(2);
    expect(rows()[0]).toContain("run-new");
    expect(rows()[1]).toContain("run-earlier");
    expect(rows()[0]).toMatch(/<time datetime="2026-01-02T00:00:00Z">2026-01-02T00:00:00Z<\/time>/i);
    expect(rows()[0]).toContain("Step 3");
    expect(rows()[0]).toContain("after superstep");
    expect(rows()[0]).toContain("&quot;count&quot;: 3");
    expect(rows()[0]).toContain("&lt;value&gt;");
    expect(rows()[0]).toContain("<details");
    expect(rows()[0]).toContain("<summary");
    expect(html()).not.toContain("<textarea");
    expect(html()).not.toContain("contenteditable");
  });

  it("names the input checkpoint saved before the first step instead of a step number", async () => {
    const api = connect();
    api.threadHistory.mockResolvedValue(page([newest, saved("checkpoint-input", "run-new", "2026-01-01T12:00:00Z", -1)]));
    mount(); await host!.settle();
    expect(rows()).toHaveLength(2);
    expect(rows()[0]).toContain("Step 3");
    expect(rows()[1]).toContain("Before the first step");
    expect(rows()[1]).not.toContain("Step 0");
  });

  it("uses the returned cursor for Older and resets to the newest separate page", async () => {
    const api = connect();
    api.threadHistory.mockResolvedValueOnce(page(undefined, "opaque/cursor?next=1")).mockResolvedValueOnce(page([oldest])).mockResolvedValueOnce(page());
    mount(); await host!.settle();
    click(host!, "thread-history-older");
    expect(html()).not.toContain("run-new");
    expect(html()).toContain("Loading thread history");
    await host!.settle();
    expect(api.threadHistory).toHaveBeenNthCalledWith(2, "thread-one", { limit: 20, before: "opaque/cursor?next=1" });
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toContain("run-oldest");
    expect(controls(host!.tree, "thread-history-older")).toHaveLength(0);
    click(host!, "thread-history-newest"); await host!.settle();
    expect(api.threadHistory).toHaveBeenNthCalledWith(3, "thread-one", { limit: 20 });
    expect(rows()).toHaveLength(2);
    expect(html()).not.toContain("run-oldest");
    expect(controls(host!.tree, "thread-history-newest")).toHaveLength(0);
  });

  it("shows an empty thread without a pagination control", async () => {
    connect().threadHistory.mockResolvedValue(page([]));
    mount(); await host!.settle();
    expect(html()).toContain("No saved checkpoints on this thread yet.");
    expect(rows()).toHaveLength(0);
    expect(controls(host!.tree, "thread-history-older")).toHaveLength(0);
    expect(controls(host!.tree, "thread-history-newest")).toHaveLength(0);
  });

  it("reports a read failure inline without showing the backend error", async () => {
    connect().threadHistory.mockRejectedValue(new Error("private backend detail"));
    mount(); await host!.settle();
    expect(html()).toContain('role="alert"');
    expect(html()).toContain("Could not read thread history.");
    expect(html()).not.toContain("private backend detail");
    expect(html()).not.toContain("No saved checkpoints");
    expect(rows()).toHaveLength(0);
  });

  it("ignores a previous thread response that arrives after the current one", async () => {
    const pending = deferred<StudioHistoryPage>(), api = connect();
    api.threadHistory.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(page([oldest]));
    mount(); threadId = "thread-two"; host!.render(); await host!.settle();
    expect(api.threadHistory).toHaveBeenNthCalledWith(2, "thread-two", { limit: 20 });
    expect(rows()[0]).toContain("run-oldest");
    pending.resolve(page()); await host!.settle();
    expect(rows()).toHaveLength(1);
    expect(html()).not.toContain("run-new");
  });

  it("ignores a previous thread error that arrives after the current page", async () => {
    const pending = deferred<StudioHistoryPage>(), api = connect();
    api.threadHistory.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(page([oldest]));
    mount(); threadId = "thread-two"; host!.render(); await host!.settle();
    pending.reject(new Error("late failure")); await host!.settle();
    expect(rows()[0]).toContain("run-oldest");
    expect(html()).not.toContain('role="alert"');
  });

  it("clears the old thread immediately and starts a different thread on its newest page", async () => {
    const pending = deferred<StudioHistoryPage>(), api = connect();
    api.threadHistory.mockResolvedValueOnce(page(undefined, "older-cursor")).mockResolvedValueOnce(page([oldest])).mockReturnValueOnce(pending.promise);
    mount(); await host!.settle(); click(host!, "thread-history-older"); await host!.settle();
    threadId = "thread-two"; host!.render();
    expect(html()).not.toContain("run-oldest");
    expect(html()).toContain("Loading thread history");
    expect(controls(host!.tree, "thread-history-newest")).toHaveLength(0);
    expect(api.threadHistory).toHaveBeenNthCalledWith(3, "thread-two", { limit: 20 });
    pending.resolve(page([])); await host!.settle();
  });

  it("ignores a late older page after returning to Newest", async () => {
    const pending = deferred<StudioHistoryPage>(), api = connect();
    api.threadHistory.mockResolvedValueOnce(page(undefined, "older-cursor")).mockReturnValueOnce(pending.promise).mockResolvedValueOnce(page([newest]));
    mount(); await host!.settle(); click(host!, "thread-history-older");
    click(host!, "thread-history-newest"); await host!.settle();
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toContain("run-new");
    pending.resolve(page([oldest])); await host!.settle();
    expect(rows()[0]).toContain("run-new");
    expect(html()).not.toContain("run-oldest");
  });

  it("can return to Newest after an older page fails", async () => {
    const api = connect();
    api.threadHistory.mockResolvedValueOnce(page(undefined, "older-cursor")).mockRejectedValueOnce(new Error("read failed")).mockResolvedValueOnce(page([newest]));
    mount(); await host!.settle(); click(host!, "thread-history-older"); await host!.settle();
    expect(html()).toContain('role="alert"');
    click(host!, "thread-history-newest"); await host!.settle();
    expect(html()).not.toContain('role="alert"');
    expect(rows()[0]).toContain("run-new");
  });

  it("clears a page while the accepted connection changes and ignores the previous read", async () => {
    const pending = deferred<StudioHistoryPage>(), api = connect();
    api.threadHistory.mockResolvedValueOnce(page()).mockReturnValueOnce(pending.promise).mockResolvedValueOnce(page([oldest]));
    mount(); await host!.settle(); connectionState.epoch = 2; host!.render();
    expect(rows()).toHaveLength(0);
    expect(html()).toContain("Loading thread history");
    connectionState.epoch = 3; host!.render(); await host!.settle();
    pending.resolve(page()); await host!.settle();
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toContain("run-oldest");
  });

  it("reads the run's thread when opened without a thread route", async () => {
    const api = connect(); threadId = undefined; selected = model("thread-from-run");
    mount(); await host!.settle();
    expect(api.threadHistory).toHaveBeenCalledExactlyOnceWith("thread-from-run", { limit: 20 });
    expect(rows()).toHaveLength(2);
  });

  it("does not request history without a selected thread", async () => {
    const api = connect(); threadId = undefined; selected = model(null);
    mount(); await host!.settle();
    expect(api.threadHistory).not.toHaveBeenCalled();
    expect(html()).toContain("Select a run with a thread");
  });

  it("uses the JSON viewer's large-value disclosure", async () => {
    const large: StudioCheckpointState = { ...newest, checkpoint: { ...newest.checkpoint, state: { text: "x".repeat(256 * 1024 + 1) } } };
    connect().threadHistory.mockResolvedValue(page([large]));
    mount(); await host!.settle();
    expect(html()).toContain("Large value");
    expect(html()).toContain("Load");
    expect(html()).not.toContain("x".repeat(100));
  });

  it("closes the drawer without starting another request", async () => {
    const api = connect(); mount(); await host!.settle();
    click(host!, "thread-history-close");
    expect(close).toHaveBeenCalledTimes(1);
    expect(api.threadHistory).toHaveBeenCalledTimes(1);
  });
});
