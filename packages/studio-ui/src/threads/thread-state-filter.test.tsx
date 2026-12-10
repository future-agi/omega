// The conversation list's state filter and shown field reach the server's query. Deterministic component interactions:
// real rail and list hook, local dependencies mocked; not browser evidence.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClientError, type StudioInfo, type StudioThread, type StudioThreadList } from "@omega/studio-protocol/client";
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

describe("the conversation list's state filter", () => {
  it("the rail sends the state filter and shown field, keeps them while paging, resets to the first page on change, and Clear keeps the shown field", async () => {
    await mount(); click(host!, "thread-filter-toggle");
    change(host!, "thread-state-key", "topic");
    change(host!, "thread-state-value", "billing");
    change(host!, "thread-shown-field", "topic"); await settle();
    const base = { entry: "support", values: '{"topic":"billing"}', extract: '{"shown":"topic"}', sort: "updatedAt", order: "desc", limit: "100" };
    expect(list).toHaveBeenLastCalledWith({ ...base, offset: "0" });
    await older();
    expect(list).toHaveBeenLastCalledWith({ ...base, offset: "100" });
    change(host!, "thread-state-value", "refund"); await settle();
    expect(list).toHaveBeenLastCalledWith({ ...base, values: '{"topic":"refund"}', offset: "0" });
    click(host!, "thread-filter-clear"); await settle();
    expect(list).toHaveBeenLastCalledWith({ entry: "support", extract: '{"shown":"topic"}', sort: "updatedAt", order: "desc", limit: "100", offset: "0" });
  });

  it("a list refused as values_scan_too_large says to narrow it in plain words", async () => {
    await mount(); click(host!, "thread-filter-toggle");
    list.mockRejectedValueOnce(new StudioClientError(400, "values_scan_too_large",
      "values reads the state of at most 1000 threads; narrow the list with another filter (entry, status, metadata, search or ids)"));
    change(host!, "thread-state-key", "topic");
    change(host!, "thread-state-value", "billing"); await settle();
    expect(html()).toContain("Too many chats to check their state (more than 1,000). Narrow the list with the agent, status, metadata or search filter first.");
    expect(html()).not.toContain("values reads the state");
  });
});
