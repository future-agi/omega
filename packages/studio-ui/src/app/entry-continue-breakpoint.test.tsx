// A bridged LangGraph static breakpoint keeps its run waiting; the bar's Continue (and ⌘↵) decides that breakpoint's row
// with {decision: "continue"}, the route the server continues it by, not the run's continue route (which refuses a
// waiting run). The decision is kept for the record and the run is read again; a row someone else decided first (409)
// only reads it again; any other failure is said in the bar's problem line.
import { Children, isValidElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  StudioClientError, type StudioClient, type StudioEntry, type StudioInterrupt, type StudioInterruptResolveRequest, type StudioRunView
} from "@omega/studio-protocol/client";
import { ActionHost, deferred } from "../presets/actions.test-helpers.js";
import { runFromView } from "../run/run-model.js";
import type { GraphRoute } from "../router/routes.js";
import { StoryColumn, type StoryColumnProps } from "../story/StoryColumn.js";
import { EntryView } from "./EntryView.js";

const h = vi.hoisted(() => ({
  resolve: vi.fn(), continueRun: vi.fn(), shownContinue: vi.fn(), refresh: vi.fn(), record: vi.fn(),
  pending: [] as unknown[], keys: undefined as undefined | { primary: () => void }, status: "waiting" as string
}));
const connection = {
  info: { capabilities: ["runs"] },
  call: <T,>(work: (api: Pick<StudioClient, "continueRun">) => Promise<T>) => work({ continueRun: h.continueRun })
};

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...await original<typeof import("@omega/studio-protocol/client")>(),
  resolveInterrupt: (api: StudioClient, id: string, request: StudioInterruptResolveRequest, options: unknown) => h.resolve(api, id, request, options)
}));
vi.mock("./hooks.js", async (original) => ({
  ...(await original<typeof import("./hooks.js")>()), useMediaQuery: () => true,
  useLoad: (key: string) => key.startsWith("entry:") ? { state: "ready", value: entry } : { state: "loading" }
}));
vi.mock("../connection/ConnectionProvider.js", async (original) => ({
  ...(await original<typeof import("../connection/ConnectionProvider.js")>()),
  useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }), useLive: () => true
}));
vi.mock("../changes/ProjectProvider.js", () => ({
  useProject: () => ({ project: { threads: {}, runs: {} }, pending: h.pending, record: h.record })
}));
vi.mock("../drift/DevEvents.js", async (original) => ({ ...(await original<typeof import("../drift/DevEvents.js")>()), useDevState: () => ({ generation: 1 }) }));
vi.mock("../run/useRun.js", () => ({
  ACTION_SETTLE_MS: 3000,
  useRun: () => ({
    model: runFromView({ ...view, status: h.status as StudioRunView["status"] }), gone: undefined, reconnecting: false, problem: undefined, busy: false,
    start: vi.fn(), cancel: vi.fn(), continueRun: h.shownContinue, runAgain: vi.fn(), refresh: h.refresh
  })
}));
vi.mock("../run/shown-run.js", () => ({ useShownRun: (model: unknown) => model }));
vi.mock("./useEntryKeys.js", () => ({ useEntryKeys: (actions: { primary: () => void }) => { h.keys = actions; } }));
vi.mock("../presets/usePresets.js", () => ({ usePresets: () => ({ chosen: null, ref: undefined }) }));
vi.mock("../editor/node-editors.js", () => ({ useNodeEditors: () => ({}) }));
vi.mock("../add-model/useEntryModel.js", () => ({ useEntryModel: () => undefined }));
vi.mock("../add-model/useModelGate.js", () => ({ useModelGateContext: () => ({}) }));
vi.mock("../breakpoints/Breakpoints.js", () => ({ useEntryBreakpoints: () => ({ set: { before: [], after: [] }, sendable: () => undefined }) }));
vi.mock("../fork/plan-preview.js", async (original) => ({ ...(await original<typeof import("../fork/plan-preview.js")>()), usePlanPreview: () => undefined }));
vi.mock("../graph/map-overlay.js", () => ({ useMapOverlay: () => ({}) }));
vi.mock("./useShownTotals.js", () => ({ useShownTotals: () => undefined }));
vi.mock("./header-slot.js", () => ({ useHeaderSlot: () => null }));
vi.mock("./workspace-actions.js", () => ({ useWorkspaceActions: () => ({ actions: [], sheet: null }) }));
vi.mock("./run-drawer.js", () => ({ RunDrawerHost: () => null, useRunDrawer: () => ({ open: undefined }) }));

const AT = "2026-11-30T00:00:00.000Z";
const entry: StudioEntry = {
  id: "graph", label: "Graph", kind: "workflow", source: { module: "./graph.py", export: "graph" }, status: "ready",
  loadError: null, runnable: true, default: true, fingerprint: "sha256:fixture"
};
const view: StudioRunView = {
  id: "shown_run", workflowId: "graph", traceId: "trace-shown_run", entryId: "graph", threadId: "chat", status: "waiting",
  createdAt: AT, updatedAt: AT, startedAt: AT, endedAt: null, output: null, supersteps: 1, checkpoints: [], steps: []
};
const row: StudioInterrupt = {
  id: "shown_run:breakpoint:cp", runId: "shown_run", threadId: "chat", entryId: "graph", workflowId: "graph", kind: "breakpoint", nodeId: "tools",
  label: null, key: "cp", checkpointId: "cp", reason: "The graph paused before tools.", input: null, answerSchema: null,
  breakpoint: { before: ["tools"], after: [], nextNodeIds: ["tools"] }, tool: null, decisions: ["continue"], status: "pending",
  createdAt: AT, updatedAt: AT, expiresAt: null, resolution: null
};
const resolved: StudioInterrupt = {
  ...row, status: "resolved", updatedAt: "2026-11-30T00:00:01.000Z",
  resolution: { decision: "continue", reason: null, answer: null, actor: "you", resolvedAt: "2026-11-30T00:00:01.000Z", receiptId: "receipt" }
};

function storyProps(tree: ReactNode): StoryColumnProps | undefined {
  for (const element of Children.toArray(tree)) {
    if (!isValidElement<{ children?: ReactNode }>(element)) continue;
    if (element.type === StoryColumn) return element.props as StoryColumnProps;
    const found = storyProps(element.props.children);
    if (found) return found;
  }
  return undefined;
}

type BreakpointStory = StoryColumnProps & { readonly onContinueBreakpoint?: (runId: string, interruptId: string) => void };
let host: ActionHost | undefined;
let story: BreakpointStory;

function mount(runId = "shown_run") {
  const route: GraphRoute = { kind: "thread", threadId: "chat", runId, xray: 0 };
  vi.stubGlobal("window", { addEventListener() {}, removeEventListener() {} });
  function Probe() {
    story = storyProps(EntryView({ route, entryId: "graph", theme: "light", navigate() {}, onThreadChange() {} }))! as BreakpointStory;
    return null;
  }
  host = new ActionHost(() => <Probe />);
}

beforeEach(() => { h.pending = [row]; h.status = "waiting"; h.keys = undefined; });
afterEach(() => {
  host?.unmount();
  host = undefined;
  vi.unstubAllGlobals();
  for (const spy of [h.resolve, h.continueRun, h.shownContinue, h.refresh, h.record]) spy.mockReset();
});

describe("Continue on a bridged breakpoint decides its row", () => {
  it("resolves the row with continue, keeps the decision and reads the run again", async () => {
    const answer = deferred<{ interrupt: StudioInterrupt }>();
    h.resolve.mockReturnValueOnce(answer.promise);
    mount();
    expect(story.onContinueBreakpoint, "the story is given the breakpoint's Continue").toBeTypeOf("function");
    story.onContinueBreakpoint!("shown_run", row.id);
    story.onContinueBreakpoint!("shown_run", row.id);
    expect(h.resolve).toHaveBeenCalledTimes(1);
    expect(h.resolve).toHaveBeenCalledWith(expect.anything(), row.id, { decision: "continue" }, { background: true });
    expect(h.continueRun).not.toHaveBeenCalled();
    expect(h.shownContinue).not.toHaveBeenCalled();
    host!.render();
    expect(story.busy, "Continue is busy while the decision is in flight").toBe(true);

    answer.resolve({ interrupt: resolved });
    await host!.settle();
    expect(h.record).toHaveBeenCalledWith(resolved);
    expect(h.refresh).toHaveBeenCalledTimes(1);
    host!.render();
    expect(story.problem).toBeUndefined();
  });

  it("a row decided elsewhere first (409) only reads the run again", async () => {
    h.resolve.mockReturnValueOnce(Promise.reject(new StudioClientError(409, "interrupt_already_resolved", "Interrupt was already resolved.")));
    mount();
    story.onContinueBreakpoint!("shown_run", row.id);
    await host!.settle();
    expect(h.refresh).toHaveBeenCalledTimes(1);
    expect(h.record).not.toHaveBeenCalled();
    host!.render();
    expect(story.problem).toBeUndefined();
  });

  it("any other failure is said in the bar's problem line", async () => {
    h.resolve.mockReturnValueOnce(Promise.reject(new StudioClientError(500, "internal", "omega dev could not continue the run.")));
    mount();
    story.onContinueBreakpoint!("shown_run", row.id);
    await host!.settle();
    host!.render();
    expect(story.problem).toBe("omega dev could not continue the run.");
    expect(h.record).not.toHaveBeenCalled();
  });

  it("⌘↵ on a waiting run paused at a bridged breakpoint decides that row", async () => {
    h.resolve.mockReturnValueOnce(new Promise(() => undefined));
    mount();
    h.keys!.primary();
    expect(h.resolve).toHaveBeenCalledWith(expect.anything(), row.id, { decision: "continue" }, { background: true });
    expect(h.shownContinue).not.toHaveBeenCalled();
  });

  it("⌘↵ on a waiting run with an open wait beside the breakpoint continues nothing", () => {
    h.pending = [row, { ...row, id: "shown_run:wait:cp", kind: "wait", breakpoint: null, decisions: ["answer"] }];
    mount();
    h.keys!.primary();
    expect(h.resolve).not.toHaveBeenCalled();
    expect(h.shownContinue).not.toHaveBeenCalled();
  });

  it("⌘↵ on a native paused run keeps the run's own Continue", () => {
    h.status = "paused"; h.pending = [];
    mount();
    h.keys!.primary();
    expect(h.shownContinue).toHaveBeenCalledTimes(1);
    expect(h.resolve).not.toHaveBeenCalled();
  });
});
