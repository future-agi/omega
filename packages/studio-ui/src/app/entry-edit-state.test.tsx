// Real EntryView action, drawer controller, narrow layout effects, and editor close/save callbacks.
// The probe leaves unrelated workspace leaves unmounted, like entry-step-focus.test.tsx.
import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioClient, StudioEntry, StudioRunView, StudioThreadStateUpdateResult } from "@omega/studio-protocol/client";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { runFromView } from "../run/run-model.js";
import { StoryColumn, type StoryColumnProps } from "../story/StoryColumn.js";
import { EntryView } from "./EntryView.js";
import { RunDrawerHost, type RunDrawerHostProps } from "./run-drawer.js";
import { loadDrawer } from "./drawer-load.test-helpers.js";

const h = vi.hoisted(() => ({ width: 800, lastRunId: "run-1", navigate: vi.fn(), send: vi.fn(), runId: "run-1", route: { kind: "home" } as Record<string, unknown> }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("./hooks.js", async (original) => ({
  ...(await original<typeof import("./hooks.js")>()),
  useMediaQuery: (query: string) => query.includes("1280") ? h.width >= 1280 : query.includes("1024") ? h.width >= 1024 : h.width < 600,
  useLoad: (key: string) => key.startsWith("entry:") || key.startsWith("edit-state-entry:") ? { state: "ready", value: entry } : { state: "loading" }
}));
vi.mock("../connection/ConnectionProvider.js", async (original) => ({
  ...(await original<typeof import("../connection/ConnectionProvider.js")>()),
  useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }), useLive: () => true
}));
vi.mock("../changes/ProjectProvider.js", async (original) => ({
  ...(await original<typeof import("../changes/ProjectProvider.js")>()), useProject: () => ({ project: { threads: { thread: { lastRunId: h.lastRunId } }, runs: {} } })
}));
vi.mock("../drift/DevEvents.js", async (original) => ({ ...(await original<typeof import("../drift/DevEvents.js")>()), useDevState: () => ({ generation: 1 }) }));
vi.mock("../run/useRun.js", () => ({ ACTION_SETTLE_MS: 3_000, useRun: () => ({ model: runFromView(view), gone: undefined }) }));
vi.mock("../run/shown-run.js", () => ({ useShownRun: (model: unknown) => model }));
vi.mock("../presets/usePresets.js", () => ({ usePresets: () => ({ chosen: null }) }));
vi.mock("../editor/node-editors.js", () => ({ useNodeEditors: () => ({ editor: () => undefined, actions: {}, menu: () => undefined }) }));
vi.mock("../add-model/useEntryModel.js", () => ({ useEntryModel: () => undefined }));
vi.mock("../add-model/useModelGate.js", () => ({ useModelGateContext: () => ({}) }));
vi.mock("../breakpoints/Breakpoints.js", async (original) => ({ ...(await original<typeof import("../breakpoints/Breakpoints.js")>()), useEntryBreakpoints: () => ({}) }));
vi.mock("../fork/plan-preview.js", async (original) => ({ ...(await original<typeof import("../fork/plan-preview.js")>()), usePlanPreview: () => undefined }));
vi.mock("../graph/map-overlay.js", async (original) => ({
  ...(await original<typeof import("../graph/map-overlay.js")>()), useMapOverlay: () => ({ statuses: undefined, taken: new Set() })
}));
vi.mock("./useShownTotals.js", () => ({ useShownTotals: () => undefined }));
vi.mock("./header-slot.js", () => ({ useHeaderSlot: () => null }));
vi.mock("./useEntryKeys.js", () => ({ useEntryKeys: () => undefined }));
vi.mock("./useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("./lazy-drawers.js", () => import("./eager-drawers.test-helpers.js"));
vi.mock("./workspace-actions.js", async (original) => ({
  ...(await original<typeof import("./workspace-actions.js")>()), useWorkspaceActions: () => ({ actions: [], sheet: null })
}));
vi.mock("../router/useRoute.js", () => ({ useRoute: () => [h.route, h.navigate] }));
vi.mock("../fork/JsonEditor.js", () => ({ JsonEditor: () => null }));

const connection = { info: { capabilities: ["runs"] }, call: <T,>(work: (api: Pick<StudioClient, "send">) => Promise<T>) => work({ send: h.send }) };
const entry: StudioEntry = {
  id: "entry", label: "Entry", kind: "workflow", source: { module: "./entry.ts", export: "default" }, status: "ready",
  loadError: null, runnable: true, default: true, fingerprint: "sha256:fixture"
};
const view: StudioRunView = {
  id: "run-1", workflowId: "entry", traceId: "trace", entryId: "entry", threadId: "thread", status: "paused",
  createdAt: "2026-11-16T00:00:00Z", updatedAt: "2026-11-16T00:00:01Z", startedAt: "2026-11-16T00:00:00Z", endedAt: null, output: null, supersteps: 1,
  checkpoints: [{ id: "cp", superstep: 0, phase: "after_superstep", createdAt: "2026-11-16T00:00:00Z", completedNodeIds: ["counter"],
    scheduledNodeIds: ["next"], nextNodeIds: ["next"], matchedEdgeIds: [], state: { nodes: { counter: { count: 2 } } } }],
  steps: [{ nodeId: "counter", kind: "tool", status: "succeeded", superstep: 0,
    startedAt: "2026-11-16T00:00:00Z", endedAt: "2026-11-16T00:00:01Z", input: null, output: { count: 2 } }]
};
const answer: StudioThreadStateUpdateResult = {
  run: { ...view, id: "run-edited" },
  plan: { kind: "fork", runId: "run-1", checkpointId: "cp", step: 1, editedNodeIds: ["counter"], inheritedNodeIds: ["counter"],
    reroute: { removedEdgeIds: [], addedEdgeIds: [] }, frontier: ["next"], wasFrontier: ["next"], willRun: ["next"], nowUnreachable: [],
    inheritedDecisions: [], droppedDecisions: [], drift: { status: "ok", reason: null, nodeIds: [], acknowledged: false }, notRewound: [] },
  state: { runId: "run-edited", threadId: "thread", status: "paused", checkpointId: "cp-edited", phase: "after_superstep", superstep: 0,
    values: { nodes: { counter: { count: 2 } } }, next: ["next"], completed: ["counter"], output: null }
};
function elements(tree: ReactNode): ReactElement<Record<string, unknown> & { children?: ReactNode }>[] {
  return Children.toArray(tree).flatMap((child) => isValidElement<Record<string, unknown> & { children?: ReactNode }>(child) ? [child, ...elements(child.props.children)] : []);
}
function propsOf<P>(tree: ReactNode, type: unknown): P {
  const found = elements(tree).find((element) => element.type === type);
  expect(found).toBeDefined(); return found!.props as P;
}
let host: ActionHost;
let tree: ReactElement;
function Probe() {
  tree = EntryView({ route: { kind: "thread", threadId: "thread", runId: h.runId, xray: 0 }, entryId: "entry", navigate: h.navigate, theme: "light", onThreadChange() {} });
  return <RunDrawerHost {...propsOf<RunDrawerHostProps>(tree, RunDrawerHost)} />;
}
// EntryView's root is the LangGraph entry scope provider; the workspace div is inside it.
const entryRoot = () => elements(tree).find((element) => element.props["data-testid"] === "entry-view")!;
const action = () => propsOf<StoryColumnProps>(tree, StoryColumn).turnActions?.find((item) => item.id === "edit-state");
const storyHidden = () => elements(tree).find((element) => element.props.className === "story-pane")!.props.hidden;
beforeAll(() => loadDrawer("edit-state"));
beforeEach(() => {
  vi.clearAllMocks(); h.width = 800; h.lastRunId = "run-1"; h.runId = "run-1"; h.route = { kind: "home" }; h.send.mockResolvedValue(answer);
  vi.stubGlobal("window", Object.assign(new EventTarget(), { location: new URL("http://studio.test/"), innerHeight: 900 }));
  vi.stubGlobal("document", new EventTarget());
});
afterEach(() => { host?.unmount(); vi.unstubAllGlobals(); });

describe("entry edit-state lifecycle", () => {
  for (const width of [600, 800, 1024, 1279]) {
    it.each(["Cancel", "Close", "Save"] as const)(`restores the story at ${width}px after %s`, async (how) => {
      h.width = width; host = new ActionHost(() => createElement(Probe));
      expect(storyHidden()).toBe(false); expect(action()).toBeDefined();
      action()!.select("run-1"); host.render();
      expect(controls(host.tree, "edit-state-save")).toHaveLength(1);
      if (width >= 1024) { expect(entryRoot().props["data-sheet"]).toBe(true); expect(storyHidden()).toBe(false); }
      if (how === "Save") {
        click(host, "edit-state-save"); await host.settle();
        expect(controls(host.tree, "edit-state-result")).toHaveLength(1);
        click(host, "edit-state-open-run"); host.render();
        expect(h.navigate).toHaveBeenLastCalledWith(expect.objectContaining({ runId: "run-edited" }));
      }
      else {
        const button = elements(host.tree).find((element) => element.type === "button" && (element.props.children === how || element.props["aria-label"] === how));
        expect(button).toBeDefined(); (button!.props.onClick as () => void)(); host.render();
      }
      expect(controls(host.tree, "edit-state-drawer")).toHaveLength(0);
      expect(storyHidden()).toBe(false);
    });
  }
  it("navigates once per fork save and once per Open run press", async () => {
    for (const width of [600, 800, 1024, 1279]) {
      h.width = width;
      h.navigate.mockClear();
      host = new ActionHost(() => createElement(Probe));
      try {
        action()!.select("run-1"); host.render();
        click(host, "edit-state-save"); await host.settle();
        expect(h.navigate, `Save at ${width}px`).toHaveBeenCalledOnce();
        const forkRoute = { kind: "thread", threadId: "thread", runId: "run-edited", xray: 0 };
        expect(h.navigate).toHaveBeenNthCalledWith(1, forkRoute);
        expect(controls(host.tree, "edit-state-result")).toHaveLength(1);
        click(host, "edit-state-open-run"); await host.settle();
        expect(h.navigate, `Open run at ${width}px`).toHaveBeenCalledTimes(2);
        expect(h.navigate).toHaveBeenNthCalledWith(2, forkRoute);
      } finally {
        host.unmount();
      }
    }
  });

  it("removes the workspace action and mounted editor when the thread advances", () => {
    host = new ActionHost(() => createElement(Probe)); action()!.select("run-1"); host.render();
    expect(controls(host.tree, "edit-state-save")).toHaveLength(1);
    h.lastRunId = "run-newer"; host.render();
    expect(action()).toBeUndefined(); expect(controls(host.tree, "edit-state-save")).toHaveLength(0);
    expect(h.send).not.toHaveBeenCalled();
  });
  it("selects the new fork on the page as soon as it is made, keeping the fork's result open", async () => {
    h.width = 1280; host = new ActionHost(() => createElement(Probe));
    action()!.select("run-1"); host.render();
    click(host, "edit-state-save"); await host.settle();
    expect(h.navigate, "the page moves to the new fork when it is made").toHaveBeenCalledWith(expect.objectContaining({ kind: "thread", runId: "run-edited" }));
    h.runId = "run-edited"; host.render(); await host.settle();
    expect(propsOf<RunDrawerHostProps>(tree, RunDrawerHost).runId, "the page shows the fork").toBe("run-edited");
    expect(controls(host.tree, "edit-state-result"), "the fork's result stays open after the page moved").toHaveLength(1);
    click(host, "edit-state-open-run"); host.render();
    expect(controls(host.tree, "edit-state-drawer"), "opening the run closes the drawer").toHaveLength(0);
  });
  it("moves the page to the fork from the turn's Edit state only once the drawer stays on its own run", async () => {
    h.width = 1280; host = new ActionHost(() => createElement(Probe));
    action()!.select("run-1"); host.render();
    let staysAsThePageMoves: string | undefined;
    h.navigate.mockImplementation(() => { staysAsThePageMoves = propsOf<RunDrawerHostProps>(tree, RunDrawerHost).control.open?.stays; });
    click(host, "edit-state-save"); await host.settle();
    expect(h.navigate, "the page moves to the new fork").toHaveBeenCalledWith(expect.objectContaining({ runId: "run-edited" }));
    expect(staysAsThePageMoves, "the drawer was already shown staying on its run when the page moved").toBe("run-edited");
    h.runId = "run-edited"; host.render(); await host.settle();
    expect(controls(host.tree, "edit-state-result"), "the fork's result stays open").toHaveLength(1);
  });
  it("moves the page to the new fork keeping the view, the open subgraph and the detail level", async () => {
    h.width = 1280; h.route = { kind: "thread", threadId: "thread", runId: "run-1", xray: 2, view: "graph", focusId: "sub" };
    host = new ActionHost(() => createElement(Probe));
    action()!.select("run-1"); host.render();
    click(host, "edit-state-save"); await host.settle();
    expect(h.navigate, "only the run changes").toHaveBeenCalledWith({ kind: "thread", threadId: "thread", runId: "run-edited", xray: 2, view: "graph", focusId: "sub" });
  });
});
