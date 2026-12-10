// The conversations list's "has feedback key = value" filter lists the matching turns from the server's run list.
// Deterministic component interactions: real rail and hooks, local dependencies mocked; not browser evidence.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClientError, type StudioInfo, type StudioRunListItem, type StudioRunListPage } from "@omega/studio-protocol/client";
import type { useConnection } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { EMPTY_PROJECT_STORE } from "../changes/project-store.js";
import { ActionHost, change, click, controls } from "../presets/actions.test-helpers.js";
import type { RailThread } from "./shown-thread.js";
import { ThreadsRail, type ThreadsRailProps } from "./ThreadsRail.js";
import { feedbackRunQuery, filtersActive, NO_FILTERS } from "./thread-words.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => undefined, useConnection: () => context }));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ ...EMPTY_PROJECT_STORE, ready: true, setLeaving: vi.fn() }) }));
vi.mock("../app/hooks.js", () => ({ useLoad: () => ({ state: "ready", value: [] }) }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: 0 }) }));
vi.mock("../run/shown-run.js", () => ({ useToolWaitingRuns: () => new Set<string>() }));
vi.mock("./ThreadRow.js", () => ({ ThreadRow: ({ shown }: { shown: RailThread }) => <li>{shown.thread.name}</li> }));

const info: StudioInfo = {
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega dev", version: "test" },
  project: { name: "feedback", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: [],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" },
  docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1048576, outputTruncationBytes: 262144 }
};
const run = (id: string, threadId: string | null, entryId = "support"): StudioRunListItem => ({
  id, workflowId: "flow", traceId: `trace-${id}`, status: "succeeded", createdAt: "2026-11-19T00:00:00Z", updatedAt: "2026-11-19T00:00:01Z",
  lastCheckpointId: null, threadId, entryId, project: null
});
const page: StudioRunListPage = { runs: [run("run_1", "thread_1"), run("run_2", null), run("run_3", "thread_9", "billing")], total: 3, nextOffset: null };
let context: ReturnType<typeof useConnection>;
let props: ThreadsRailProps;
let host: ActionHost | undefined;
const spyRuns = (connection: StudioConnection) => vi.spyOn(connection.api, "listRuns").mockResolvedValue(page);
let runs: ReturnType<typeof spyRuns>;
const html = () => renderToStaticMarkup(host!.tree);
async function settle() { await vi.advanceTimersByTimeAsync(200); await host!.settle(); }
async function mount() { host = new ActionHost(() => <ThreadsRail {...props} />); await settle(); click(host, "thread-filter-toggle"); }

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage: { getItem: () => "open", setItem: vi.fn() } }));
  const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
  context = { connection, epoch: 1, gate: { kind: "ready", info } };
  vi.spyOn(connection.api, "listThreads").mockResolvedValue({ threads: [], total: 0, nextOffset: null });
  runs = spyRuns(connection);
  props = { entryId: "support", currentThreadId: undefined, currentRunId: undefined, refresh: "", stateless: false,
    navigate: vi.fn(), onChange: vi.fn(), newConversation: false };
});
afterEach(() => { host?.unmount(); host = undefined; vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("the feedback filter's words", () => {
  it("is active with a key, and asks the run list for the key and, when given, the value", () => {
    expect(filtersActive({ ...NO_FILTERS, feedbackKey: "thumbs" })).toBe(true);
    expect(filtersActive({ ...NO_FILTERS, feedbackValue: "true" })).toBe(false);
    expect(feedbackRunQuery({ ...NO_FILTERS, feedbackKey: " thumbs ", feedbackValue: " true " })).toEqual({ feedbackKey: "thumbs", feedbackValue: "true", limit: 100, offset: 0 });
    expect(feedbackRunQuery({ ...NO_FILTERS, feedbackKey: "thumbs" }, 100, 100)).toEqual({ feedbackKey: "thumbs", limit: 100, offset: 100 });
    expect(feedbackRunQuery({ ...NO_FILTERS, feedbackValue: "true" })).toBeUndefined();
  });
});

describe("the conversation list's feedback filter", () => {
  it("lists this agent's turns with that feedback, opens one, and goes back to conversations when cleared", async () => {
    await mount();
    expect(runs).not.toHaveBeenCalled();
    change(host!, "thread-feedback-key", "thumbs");
    change(host!, "thread-feedback-value", "true"); await settle();
    expect(runs).toHaveBeenLastCalledWith({ feedbackKey: "thumbs", feedbackValue: "true", limit: 100, offset: 0 });
    const items = controls(host!.tree, "feedback-run");
    expect(items).toHaveLength(2);
    expect(html()).not.toContain("run_3");
    click(host!, "feedback-run", 0);
    expect(props.navigate).toHaveBeenLastCalledWith({ kind: "thread", threadId: "thread_1", runId: "run_1", xray: 0 });
    click(host!, "feedback-run", 1);
    expect(props.navigate).toHaveBeenLastCalledWith({ kind: "entry", entryId: "support", runId: "run_2", xray: 0 });
    click(host!, "thread-filter-clear"); await settle();
    expect(controls(host!.tree, "feedback-run")).toHaveLength(0);
  });
  it("lists every agent's matching turns with All agents", async () => {
    await mount();
    change(host!, "thread-entry-filter", "all");
    change(host!, "thread-feedback-key", "thumbs"); await settle();
    expect(runs).toHaveBeenLastCalledWith({ feedbackKey: "thumbs", limit: 100, offset: 0 });
    expect(controls(host!.tree, "feedback-run")).toHaveLength(3);
  });
  it("says when no turn has that feedback", async () => {
    runs.mockResolvedValue({ runs: [], total: 0, nextOffset: null });
    await mount();
    change(host!, "thread-feedback-key", "correctness"); await settle();
    expect(html()).toContain("No turns have this feedback.");
  });
  it("says what is wrong with a refused key", async () => {
    runs.mockRejectedValue(new StudioClientError(400, "invalid_request", "bad", { field: "feedbackKey" }));
    await mount();
    change(host!, "thread-feedback-key", "-bad"); await settle();
    expect(html()).toContain('role="alert"');
    expect(html()).toContain("A feedback key starts with a letter or digit");
  });
});
