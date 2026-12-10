import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioCheckpointState, StudioClient, StudioHistoryPage } from "@omega/studio-protocol/client";
import { ActionHost, click, controls, deferred } from "../presets/actions.test-helpers.js";
import { ThreadHistoryDrawer } from "./ThreadHistoryDrawer.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
// The thread's own runs, oldest first, name each turn as the conversations list does; a label holds across pages.
const turnOrder = vi.hoisted(() => ["run-oldest", "run-z-older", "run-older", "run-tied-older", "run-a-newer", "run-newer", "run-tied-newer", "run-equal", "run-arrivals", "run-bad", "run-invalid"]);
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ project: { threads: { "thread-one": {
  lastRunId: "run-newer", lastRunStatus: "running", runs: turnOrder.map((id) => ({ id, status: "succeeded", toolCallWaiting: false })) } } } }) }));
const connectionState = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1 }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => connectionState }));

type State = StudioCheckpointState["checkpoint"]["state"];
function saved(id: string, runId: string, createdAt: string, state: State): StudioCheckpointState {
  return { runId, threadId: "thread-one", checkpoint: {
    id, createdAt, state, superstep: 0, phase: "after_superstep",
    completedNodeIds: [], scheduledNodeIds: [], nextNodeIds: [], matchedEdgeIds: []
  } };
}
// Lexical timestamp order is the opposite of actual time order. IDs deliberately collide across runs.
const newer = saved("same-id", "run-newer", "2026-01-01T00:30:00-02:00", { count: 2, added: { text: "<new>" }, stable: [1, 2] });
const older = saved("same-id", "run-older", "2026-01-01T01:00:00Z", { count: 1, removed: false, stable: [1, 2] });
const oldest = saved("oldest-id", "run-oldest", "2025-12-31T00:00:00Z", { count: 0 });
const page = (items: readonly StudioCheckpointState[] = [newer, older, oldest], before: string | null = null): StudioHistoryPage => ({ order: "newest_first", items, before });
function connect() {
  const read: StudioClient["threadHistory"] = async () => page();
  const api = { threadHistory: vi.fn(read) };
  connectionState.connection.call.mockImplementation((callback: (client: Pick<StudioClient, "threadHistory">) => Promise<StudioHistoryPage>) => callback(api));
  return api;
}
let host: ActionHost | undefined;
let threadId = "thread-one";
function mount() {
  host = new ActionHost(() => <ThreadHistoryDrawer close={() => undefined} entryId="entry" runId="run-newer" run={undefined} threadId={threadId} focus={undefined} />);
  return host;
}
const html = () => renderToStaticMarkup(<>{host!.tree}</>);
const markup = (id: string, index = 0) => renderToStaticMarkup(<>{controls(host!.tree, id)[index]}</>);
function compare(index: number) {
  const button = controls(host!.tree, "thread-history-compare")[index];
  expect(button, "each saved checkpoint needs a Compare toggle").toBeDefined();
  expect(button!.type).toBe("button");
  expect(button!.props.disabled).not.toBe(true);
  click(host!, "thread-history-compare", index);
}
const pressed = () => controls(host!.tree, "thread-history-compare").map((_, index) => markup("thread-history-compare", index).includes('aria-pressed="true"'));
// The comparison reads in words; its field diff (these tests' subject) opens under "Show raw changes".
function openRaw() {
  if (renderToStaticMarkup(<>{controls(host!.tree, "history-compare-raw-toggle")}</>).includes('aria-expanded="false"')) click(host!, "history-compare-raw-toggle");
}
const rows = () => { openRaw(); return controls(host!.tree, "history-compare-row"); };
const row = (key: string) => rows().find((item) => renderToStaticMarkup(item).includes(`<code>${key}</code>`));
function value(key: string, side: "before" | "after") {
  const change = row(key);
  expect(change, `missing diff for ${key}`).toBeDefined();
  return renderToStaticMarkup(<>{controls(change, `history-compare-${side}`)}</>);
}
const turnName = (runId: string) => `Turn ${turnOrder.indexOf(runId) + 1} · `;
function direction(from: string, to: string) {
  expect(markup("history-compare-from")).toContain(`From: ${turnName(from)}`);
  expect(markup("history-compare-to")).toContain(`To: ${turnName(to)}`);
}

beforeEach(() => { vi.clearAllMocks(); connectionState.epoch = 1; threadId = "thread-one"; });
afterEach(() => { host?.unmount(); host = undefined; });

describe("saved checkpoint comparisons", () => {
  it("offers native unpressed Compare toggles in each point's card, not in its line, and toggles a choice off", async () => {
    connect(); mount(); await host!.settle();
    expect(controls(host!.tree, "thread-history-compare")).toHaveLength(3);
    expect(pressed()).toEqual([false, false, false]);
    for (const summary of html().matchAll(/<summary[^>]*>([^]*?)<\/summary>/g)) expect(summary[1]).not.toContain("<button");
    for (const checkpoint of controls(host!.tree, "thread-history-checkpoint")) {
      expect(controls(checkpoint, "thread-history-compare")).toHaveLength(1);
    }
    compare(0);
    expect(pressed()).toEqual([true, false, false]);
    expect(controls(host!.tree, "history-compare")).toHaveLength(0);
    compare(0);
    expect(pressed()).toEqual([false, false, false]);
  });

  it("compares cross-run duplicate IDs by parsed time, rendering changed, added and removed JSON read-only", async () => {
    const api = connect(); mount(); await host!.settle(); compare(0); compare(1);
    expect(pressed()).toEqual([true, true, false]);
    direction("run-older", "run-newer");
    expect(rows()).toHaveLength(3);
    expect(value("count", "before")).toContain(">1<");
    expect(value("count", "after")).toContain(">2<");
    expect(renderToStaticMarkup(row("count")!)).toContain("Changed");
    expect(renderToStaticMarkup(row("added")!)).toContain("Added");
    expect(value("added", "before")).toContain("Not present");
    expect(value("added", "after")).toContain("&lt;new&gt;");
    expect(renderToStaticMarkup(row("removed")!)).toContain("Removed");
    expect(value("removed", "before")).toContain("false");
    expect(value("removed", "after")).toContain("Not present");
    expect(row("stable")).toBeUndefined();
    expect(markup("history-compare")).toContain('role="group" aria-label="Before count"');
    expect(markup("history-compare")).toContain('role="group" aria-label="After count"');
    expect(markup("history-compare")).toContain('class="field-diff-values"');
    expect(html()).not.toMatch(/<textarea|contenteditable|<input/);
    expect(api.threadHistory).toHaveBeenCalledTimes(1);
  });

  it("orders the pair chronologically regardless of click order", async () => {
    connect(); mount(); await host!.settle(); compare(1); compare(0);
    direction("run-older", "run-newer");
  });

  describe("equal createdAt saved points", () => {
    const createdAt = "2026-01-01T00:00:00Z";
    // History order, not lexical identity or click order, determines which snapshot is older.
    const tiedNewer = saved("a-newer", "run-a-newer", createdAt, { added: "new value" });
    const tiedOlder = saved("z-older", "run-z-older", createdAt, { removed: "old value" });

    it.each(["newer first", "older first"] as const)("uses newest-first history order on one page when selected %s", async (order) => {
      connect().threadHistory.mockResolvedValue(page([tiedNewer, tiedOlder]));
      mount(); await host!.settle();
      for (const index of order === "newer first" ? [0, 1] : [1, 0]) compare(index);
      expect(pressed()).toEqual([true, true]);
      direction("run-z-older", "run-a-newer");
      expect(renderToStaticMarkup(row("added")!)).toContain("Added");
      expect(value("added", "before")).toContain("Not present");
      expect(value("added", "after")).toContain("new value");
      expect(renderToStaticMarkup(row("removed")!)).toContain("Removed");
      expect(value("removed", "before")).toContain("old value");
      expect(value("removed", "after")).toContain("Not present");
    });

    it.each(["newer first", "older first"] as const)("preserves history order across Older and back to Newest when selected %s", async (order) => {
      const api = connect();
      // The newer endpoint has a larger page-local index than the older endpoint.
      const newestPage = page([newer, tiedNewer], "tied-older-cursor");
      api.threadHistory.mockResolvedValueOnce(newestPage).mockResolvedValueOnce(page([tiedOlder])).mockResolvedValueOnce(newestPage);
      mount(); await host!.settle();
      if (order === "newer first") compare(1);
      click(host!, "thread-history-older"); await host!.settle();
      expect(pressed()).toEqual([false]);
      compare(0);
      if (order === "newer first") direction("run-z-older", "run-a-newer");
      click(host!, "thread-history-newest"); await host!.settle();
      if (order === "older first") compare(1);
      expect(pressed()).toEqual([false, true]);
      direction("run-z-older", "run-a-newer");
      expect(renderToStaticMarkup(row("added")!)).toContain("Added");
      expect(renderToStaticMarkup(row("removed")!)).toContain("Removed");
      expect(api.threadHistory).toHaveBeenCalledTimes(3);
      expect(api.threadHistory).toHaveBeenNthCalledWith(2, "thread-one", { limit: 20, before: "tied-older-cursor" });
      expect(api.threadHistory).toHaveBeenNthCalledWith(3, "thread-one", { limit: 20 });
    });

    it("Swap explicitly reverses tied endpoints and Added/Removed without another read", async () => {
      const api = connect();
      api.threadHistory.mockResolvedValue(page([tiedNewer, tiedOlder]));
      mount(); await host!.settle(); compare(1); compare(0);
      direction("run-z-older", "run-a-newer");
      click(host!, "history-compare-swap");
      direction("run-a-newer", "run-z-older");
      expect(renderToStaticMarkup(row("added")!)).toContain("Removed");
      expect(value("added", "before")).toContain("new value");
      expect(value("added", "after")).toContain("Not present");
      expect(renderToStaticMarkup(row("removed")!)).toContain("Added");
      expect(value("removed", "before")).toContain("Not present");
      expect(value("removed", "after")).toContain("old value");
      click(host!, "history-compare-swap");
      direction("run-z-older", "run-a-newer");
      expect(renderToStaticMarkup(row("added")!)).toContain("Added");
      expect(renderToStaticMarkup(row("removed")!)).toContain("Removed");
      expect(api.threadHistory).toHaveBeenCalledTimes(1);
    });
  });

  it("Swap reverses endpoints and additions/removals without another read", async () => {
    const api = connect(); mount(); await host!.settle(); compare(0); compare(1);
    click(host!, "history-compare-swap");
    direction("run-newer", "run-older");
    expect(value("count", "before")).toContain(">2<");
    expect(value("count", "after")).toContain(">1<");
    expect(renderToStaticMarkup(row("added")!)).toContain("Removed");
    expect(renderToStaticMarkup(row("removed")!)).toContain("Added");
    click(host!, "history-compare-swap");
    direction("run-older", "run-newer");
    expect(api.threadHistory).toHaveBeenCalledTimes(1);
  });

  it("reports equal nested states without a changed row", async () => {
    const equal = saved("equal", "run-equal", "2026-01-02T00:00:00Z", { stable: [1, 2], added: { text: "<new>" }, count: 2 });
    connect().threadHistory.mockResolvedValue(page([equal, newer]));
    mount(); await host!.settle(); compare(0); compare(1);
    expect(markup("history-compare")).toContain("No fields changed.");
    expect(rows()).toHaveLength(0);
  });

  it("a third choice replaces the first clicked, not the oldest timestamp, even after Swap", async () => {
    connect(); mount(); await host!.settle(); compare(0); compare(1);
    click(host!, "history-compare-swap"); compare(2);
    expect(pressed()).toEqual([false, true, true]);
    direction("run-oldest", "run-older");
    expect(value("count", "before")).toContain(">0<");
    expect(value("count", "after")).toContain(">1<");
  });

  it("retains snapshots across Older and Newest, including a pair spanning pages", async () => {
    const pending = deferred<StudioHistoryPage>(), api = connect();
    api.threadHistory.mockResolvedValueOnce(page([newer, older], "older-cursor")).mockReturnValueOnce(pending.promise).mockResolvedValueOnce(page([newer, older], "older-cursor"));
    mount(); await host!.settle(); compare(0); compare(1);
    click(host!, "thread-history-older");
    direction("run-older", "run-newer");
    pending.resolve(page([oldest])); await host!.settle();
    expect(pressed()).toEqual([false]);
    direction("run-older", "run-newer");
    compare(0);
    direction("run-oldest", "run-older");
    click(host!, "thread-history-newest"); await host!.settle();
    expect(pressed()).toEqual([false, true]);
    direction("run-oldest", "run-older");
    expect(api.threadHistory).toHaveBeenNthCalledWith(2, "thread-one", { limit: 20, before: "older-cursor" });
    expect(api.threadHistory).toHaveBeenNthCalledWith(3, "thread-one", { limit: 20 });
  });

  it("Clear removes both choices and direction, then a new pair starts older to newer", async () => {
    connect(); mount(); await host!.settle(); compare(0); compare(1);
    click(host!, "history-compare-swap"); click(host!, "history-compare-clear");
    expect(pressed()).toEqual([false, false, false]);
    expect(controls(host!.tree, "history-compare")).toHaveLength(0);
    compare(0); compare(1);
    direction("run-older", "run-newer");
  });

  it("keeps Clear mounted and enabled when its selection is reset", async () => {
    connect(); mount(); await host!.settle();
    for (const count of [1, 2]) {
      for (let index = 0; index < count; index++) compare(index);
      click(host!, "history-compare-clear");
      const clear = controls(host!.tree, "history-compare-clear");
      expect(clear).toHaveLength(1);
      expect(clear[0]!.props.disabled).not.toBe(true);
      expect(html()).toContain('aria-live="polite" data-testid="history-compare-status">Pick 2 saved points to compare');
    }
  });

  it("Clear also resets a single choice", async () => {
    connect(); mount(); await host!.settle(); compare(0);
    click(host!, "history-compare-clear");
    expect(pressed()).toEqual([false, false, false]);
  });

  it.each(["thread", "epoch", "connection"] as const)("clears selections immediately on a %s change and does not revive them", async (change) => {
    const pending = deferred<StudioHistoryPage>(), api = connect();
    api.threadHistory.mockResolvedValueOnce(page()).mockReturnValueOnce(pending.promise);
    mount(); await host!.settle(); compare(0); compare(1);
    if (change === "thread") threadId = "thread-two";
    if (change === "epoch") connectionState.epoch++;
    if (change === "connection") connectionState.connection = { call: vi.fn(connectionState.connection.call.getMockImplementation()) };
    host!.render();
    expect(controls(host!.tree, "history-compare")).toHaveLength(0);
    expect(html()).not.toContain("run-newer");
    pending.resolve(page()); await host!.settle();
    expect(pressed()).toEqual([false, false, false]);
    compare(0);
    expect(controls(host!.tree, "history-compare")).toHaveLength(0);
  });

  it.each(["runId", "id", "createdAt", "state"] as const)("does not read inherited %s when creating a comparison choice", async (field) => {
    const invalid = saved("invalid", "run-invalid", "2026-01-03T00:00:00Z", { secret: true });
    const target = field === "runId" ? invalid : invalid.checkpoint;
    Reflect.deleteProperty(target, field);
    Object.setPrototypeOf(target, Object.defineProperty({}, field, { get() { throw new Error(`Inherited ${field} must not be read`); } }));
    connect().threadHistory.mockResolvedValue(page([newer, older, invalid]));
    mount(); await host!.settle(); compare(0); compare(1);
    expect(controls(host!.tree, "thread-history-compare")[2]!.props.disabled).toBe(true);
    direction("run-older", "run-newer");
    expect(markup("history-compare")).not.toContain("secret");
  });

  it.each([false, true])("refreshes a kept tied checkpoint's position by run and checkpoint identity after returning to Newest, swapped: %s", async (swapped) => {
    const tiedNewer = saved("shared-id", "run-tied-newer", "2026-01-01T00:00:00Z", { added: "new" });
    const tiedOlder = saved("shared-id", "run-tied-older", "2026-01-01T00:00:00Z", { removed: "old" });
    const api = connect();
    api.threadHistory.mockResolvedValueOnce(page([tiedNewer], "older-cursor"))
      .mockResolvedValueOnce(page([tiedOlder]))
      .mockResolvedValueOnce(page([newer, older, tiedNewer, tiedOlder]));
    mount(); await host!.settle();
    if (swapped) compare(0);
    click(host!, "thread-history-older"); await host!.settle(); compare(0);
    if (swapped) click(host!, "history-compare-swap");
    click(host!, "thread-history-newest"); await host!.settle();
    if (!swapped) compare(2);
    expect(pressed()).toEqual([false, false, true, true]);
    direction(swapped ? "run-tied-newer" : "run-tied-older", swapped ? "run-tied-older" : "run-tied-newer");
    expect(renderToStaticMarkup(row("added")!)).toContain(swapped ? "Removed" : "Added");
    click(host!, "history-compare-swap");
    direction(swapped ? "run-tied-older" : "run-tied-newer", swapped ? "run-tied-newer" : "run-tied-older");
    expect(api.threadHistory).toHaveBeenCalledTimes(3);
  });

  it.each([false, true])("keeps absent tied endpoints ordered after returning to a full Newest page, swapped: %s", async (swapped) => {
    const tiedNewer = saved("shared-id", "run-tied-newer", "2026-01-01T00:00:00Z", { added: "new" });
    const tiedOlder = saved("shared-id", "run-tied-older", "2026-01-01T00:00:00Z", { removed: "old" });
    const arrivals = Array.from({ length: 20 }, (_, index) => saved(`arrival-${index}`, "run-arrivals", "2026-01-01T00:00:00Z", {}));
    const api = connect();
    api.threadHistory.mockResolvedValueOnce(page([tiedNewer, tiedOlder], "older-cursor"))
      .mockResolvedValueOnce(page([oldest])).mockResolvedValueOnce(page(arrivals, "shifted-cursor"))
      .mockResolvedValueOnce(page([tiedNewer, tiedOlder]));
    mount(); await host!.settle(); compare(0); compare(1);
    if (swapped) click(host!, "history-compare-swap");
    click(host!, "thread-history-older"); await host!.settle();
    click(host!, "thread-history-newest"); await host!.settle();
    direction(swapped ? "run-tied-newer" : "run-tied-older", swapped ? "run-tied-older" : "run-tied-newer");
    expect(pressed()).toEqual(Array.from({ length: 20 }, () => false));
    // A visible endpoint must be newer than either retained endpoint, even at index 19.
    compare(19);
    direction("run-tied-older", "run-arrivals");
    click(host!, "thread-history-older"); await host!.settle();
    expect(pressed()).toEqual([false, true]);
    compare(0);
    direction("run-tied-newer", "run-arrivals");
    expect(api.threadHistory).toHaveBeenLastCalledWith("thread-one", { limit: 20, before: "shifted-cursor" });
  });

  it.each(["items", "checkpoint", "runId", "id"] as const)("does not read inherited %s while refreshing saved positions", async (field) => {
    const invalid = saved("same-id", "run-older", "2026-01-01T01:00:00Z", {});
    const refreshed = page([invalid, newer, older]);
    const target = field === "items" ? refreshed : field === "id" ? invalid.checkpoint : invalid;
    Reflect.deleteProperty(target, field);
    Object.setPrototypeOf(target, Object.defineProperty({}, field, { get() { throw new Error(`Inherited ${field} must not be read`); } }));
    const api = connect();
    api.threadHistory.mockResolvedValueOnce(page([newer, older], "older-cursor"))
      .mockResolvedValueOnce(page([oldest])).mockResolvedValueOnce(refreshed);
    mount(); await host!.settle(); compare(0); compare(1);
    click(host!, "thread-history-older"); await host!.settle();
    click(host!, "thread-history-newest"); await host!.settle();
    direction("run-older", "run-newer");
    expect(api.threadHistory).toHaveBeenCalledTimes(3);
  });

  it("does not offer an invalid timestamp as a chronological endpoint", async () => {
    connect().threadHistory.mockResolvedValue(page([newer, saved("bad-time", "run-bad", "not a time", {})]));
    mount(); await host!.settle(); compare(0);
    expect(controls(host!.tree, "thread-history-compare")[1]!.props.disabled).toBe(true);
  });
});
