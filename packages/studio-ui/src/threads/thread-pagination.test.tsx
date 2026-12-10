// Deterministic component interactions: real rail and list hook, local dependencies mocked; not browser evidence.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioInfo, StudioThread, StudioThreadList } from "@omega/studio-protocol/client";
import type { useConnection } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { EMPTY_PROJECT_STORE } from "../changes/project-store.js";
import { ActionHost, change, click, controls, deferred } from "../presets/actions.test-helpers.js";
import type { RailThread } from "./shown-thread.js";
import { ThreadsRail, type ThreadsRailProps } from "./ThreadsRail.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => undefined, useConnection: () => context }));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ ...EMPTY_PROJECT_STORE, ready: true, setLeaving: vi.fn() }) }));
vi.mock("../app/hooks.js", () => ({ useLoad: () => ({ state: "ready", value: [] }) }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: 0 }) }));
vi.mock("../run/shown-run.js", () => ({ useToolWaitingRuns: () => new Set<string>() }));
vi.mock("./ThreadRow.js", () => ({ ThreadRow: ({ shown }: { shown: RailThread }) => <li>{shown.thread.name}</li> }));

const info: StudioInfo = {
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega dev", version: "test" },
  project: { name: "paging", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: [],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" },
  docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1048576, outputTruncationBytes: 262144 }
};
const thread = (number: number): StudioThread => ({
  id: `thread_${number}`, name: `Conversation ${number}`, entryId: "support", metadata: {}, status: "idle",
  runs: [], runCount: 0, lastRunId: null, lastRunStatus: null,
  createdAt: "2020-01-01T00:00:00Z", updatedAt: "2020-01-01T00:00:00Z"
});
const first: StudioThreadList = { threads: Array.from({ length: 100 }, (_, i) => thread(i + 1)), total: 101, nextOffset: 100 };
const last: StudioThreadList = { threads: [thread(101)], total: 101, nextOffset: null };
let context: ReturnType<typeof useConnection>;
let props: ThreadsRailProps;
let host: ActionHost | undefined;
const spyList = (connection: StudioConnection) => vi.spyOn(connection.api, "listThreads").mockResolvedValue(first);
let list: ReturnType<typeof spyList>;
const html = () => renderToStaticMarkup(host!.tree);
const enabled = (id: string) => controls(host!.tree, id).some((control) => control.props.disabled !== true);
const next = () => click(host!, "thread-next-page");
const previous = () => click(host!, "thread-previous-page");
async function settle() { await vi.advanceTimersByTimeAsync(200); await host!.settle(); }
async function mount() { host = new ActionHost(() => <ThreadsRail {...props} />); await settle(); }
async function older() { list.mockResolvedValueOnce(last); next(); await settle(); }

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage: { getItem: () => "open", setItem: vi.fn() } }));
  const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
  context = { connection, epoch: 1, gate: { kind: "ready", info } };
  list = spyList(connection);
  props = { entryId: "support", currentThreadId: undefined, currentRunId: undefined, refresh: "", stateless: false,
    navigate: vi.fn(), onChange: vi.fn(), newConversation: false };
});
afterEach(() => { host?.unmount(); host = undefined; vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("conversation page replacement", () => {
  it("shows no page controls, and no disabled control, when every conversation fits on one page", async () => {
    list.mockResolvedValue({ threads: [thread(1)], total: 1, nextOffset: null });
    await mount();
    expect(controls(host!.tree, "thread-previous-page")).toHaveLength(0);
    expect(controls(host!.tree, "thread-next-page")).toHaveLength(0);
    expect(html()).not.toMatch(/<button[^>]*disabled/);
  });

  it("shows only the page step that can act", async () => {
    await mount();
    expect(controls(host!.tree, "thread-next-page")).toHaveLength(1);
    expect(controls(host!.tree, "thread-previous-page")).toHaveLength(0);
    await older();
    expect(controls(host!.tree, "thread-next-page")).toHaveLength(0);
    expect(controls(host!.tree, "thread-previous-page")).toHaveLength(1);
  });

  it("reaches conversation 101, stops at the final page, and reads the previous page again", async () => {
    await mount();
    expect(list).toHaveBeenLastCalledWith({ entry: "support", sort: "updatedAt", order: "desc", limit: "100", offset: "0" });
    expect(enabled("thread-next-page")).toBe(true);
    expect(enabled("thread-previous-page")).toBe(false);
    expect(html()).toContain("Showing 100 of 101 chats.");
    await older();
    expect(list).toHaveBeenLastCalledWith({ entry: "support", sort: "updatedAt", order: "desc", limit: "100", offset: "100" });
    expect(html()).toContain("Conversation 101</li>");
    expect(html()).not.toContain("Conversation 1</li>");
    expect(html()).toContain("Showing 1 of 101 chats.");
    expect(enabled("thread-next-page")).toBe(false);
    expect(enabled("thread-previous-page")).toBe(true);
    previous(); await settle();
    expect(list).toHaveBeenCalledTimes(3);
    expect(list.mock.calls.at(-1)?.[0]?.offset).toBe("0");
    expect(html()).toContain("Conversation 1</li>");
    expect(html()).not.toContain("Conversation 101</li>");
  });

  it("preserves search, status and all-agent scope while paging", async () => {
    await mount(); click(host!, "thread-filter-toggle");
    change(host!, "thread-status-filter", "idle");
    change(host!, "thread-entry-filter", "all");
    change(host!, "thread-search", " ada "); await settle();
    await older();
    expect(list).toHaveBeenLastCalledWith({ search: "ada", status: "idle", sort: "updatedAt", order: "desc", limit: "100", offset: "100" });
  });

  it.each(["search", "status", "scope", "recency", "entry", "connection", "epoch"] as const)("resets to the first page on %s and hides old rows before its response", async (target) => {
    await mount(); await older(); click(host!, "thread-filter-toggle");
    const pending = deferred<StudioThreadList>();
    if (target === "connection") {
      const connection = new StudioConnection("http://127.0.0.1:4191", undefined);
      list = spyList(connection); context = { ...context, connection };
    }
    list.mockReturnValueOnce(pending.promise);
    if (target === "entry") props = { ...props, entryId: "other" };
    else if (target === "epoch") context = { ...context, epoch: context.epoch + 1 };
    else if (target === "search") change(host!, "thread-search", "needle");
    else if (target === "status") change(host!, "thread-status-filter", "idle");
    else if (target === "scope") change(host!, "thread-entry-filter", "all");
    else if (target === "recency") change(host!, "thread-recency-filter", "hour");
    host!.render();
    expect(html()).not.toContain("Conversation 101</li>");
    expect(enabled("thread-previous-page")).toBe(false);
    await settle();
    expect(list.mock.calls.at(-1)?.[0]?.offset).toBe("0");
    pending.resolve({ threads: [thread(202)], total: 1, nextOffset: null }); await host!.settle();
    expect(html()).not.toContain("Conversation 101</li>");
    if (target !== "recency") expect(html()).toContain("Conversation 202</li>");
  });

  it("ignores a pending older-page response after a filter changes", async () => {
    await mount();
    const pending = deferred<StudioThreadList>(); list.mockReturnValueOnce(pending.promise);
    next(); expect(html()).not.toContain("Conversation 1</li>"); await settle();
    list.mockResolvedValueOnce({ threads: [thread(202)], total: 1, nextOffset: null });
    change(host!, "thread-search", "needle"); await settle();
    expect(list.mock.calls.at(-1)?.[0]?.offset).toBe("0");
    pending.resolve(last); await host!.settle();
    expect(html()).toContain("Conversation 202</li>");
    expect(html()).not.toContain("Conversation 101</li>");
    expect(enabled("thread-next-page")).toBe(false);
  });

  it("fences a delayed page when leaving and returning to the same offset", async () => {
    await mount();
    const pending = deferred<StudioThreadList>(); list.mockReturnValueOnce(pending.promise);
    next(); await settle(); previous(); await settle();
    list.mockResolvedValueOnce({ threads: [thread(303)], total: 101, nextOffset: null }); next(); await settle();
    pending.resolve(last); await host!.settle();
    expect(html()).toContain("Conversation 303</li>");
    expect(html()).not.toContain("Conversation 101</li>");
  });

  it("resets and fences a pending page when the same connection replaces its API", async () => {
    await mount();
    const pending = deferred<StudioThreadList>(); list.mockReturnValueOnce(pending.promise);
    next(); await settle();
    vi.spyOn(context.connection, "probe").mockResolvedValue({ kind: "ready", info });
    await context.connection.useKey("local-fixture-key");
    list = spyList(context.connection);
    host!.render(); await settle();
    expect(list.mock.calls.at(-1)?.[0]?.offset).toBe("0");
    pending.resolve(last); await host!.settle();
    expect(html()).toContain("Conversation 1</li>");
    expect(html()).not.toContain("Conversation 101</li>");
  });

  it("keeps Previous usable after a subsequent page fails", async () => {
    await mount(); list.mockRejectedValueOnce(new Error("Page unavailable")); next(); await settle();
    expect(html()).toContain("Page unavailable");
    expect(html()).not.toContain("Conversation 1</li>");
    expect(enabled("thread-next-page")).toBe(false);
    expect(enabled("thread-previous-page")).toBe(true);
    previous(); await settle();
    expect(list.mock.calls.at(-1)?.[0]?.offset).toBe("0");
    expect(html()).toContain("Conversation 1</li>");
    expect(html()).not.toContain("Page unavailable");
  });

  it("labels an empty recency-filtered page without hiding the server's next page", async () => {
    await mount(); click(host!, "thread-filter-toggle"); change(host!, "thread-recency-filter", "hour"); await settle();
    expect(html()).toContain("Showing 0 of 101 chats.");
    expect(html()).not.toContain("on the server");
    expect(html()).not.toContain("before recency filtering");
    expect(html()).not.toContain("No chats match");
    expect(html()).not.toContain("No conversations match");
    expect(enabled("thread-next-page")).toBe(true);
    await older();
    expect(html()).toContain("Showing 0 of 101 chats.");
    expect(enabled("thread-previous-page")).toBe(true);
    expect(enabled("thread-next-page")).toBe(false);
  });

  it("keeps current rows mounted while refreshing and ignores an obsolete refresh", async () => {
    await mount();
    const pending = deferred<StudioThreadList>(); list.mockReturnValueOnce(pending.promise);
    props = { ...props, refresh: "changed" }; host!.render();
    expect(html()).toContain("Conversation 1</li>");
    await settle();
    expect(html()).toContain("Conversation 1</li>");
    list.mockResolvedValueOnce({ threads: [thread(202)], total: 1, nextOffset: null });
    props = { ...props, refresh: "changed-again" }; host!.render(); await settle();
    pending.resolve(last); await host!.settle();
    expect(html()).toContain("Conversation 202</li>");
    expect(html()).not.toContain("Conversation 101</li>");
  });

  it("renders the initial rail with the real server-rendering hooks", () => {
    expect(() => renderToStaticMarkup(<ThreadsRail {...props} />)).not.toThrow();
  });

  it("ignores inherited next-page metadata", async () => {
    const inherited: StudioThreadList = { ...first };
    Reflect.deleteProperty(inherited, "nextOffset"); Object.setPrototypeOf(inherited, { nextOffset: 100 });
    list.mockResolvedValueOnce(inherited); await mount();
    expect(enabled("thread-next-page")).toBe(false);
  });
});
