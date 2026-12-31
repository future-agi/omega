// RED first: EntryView supplies the actions to the real TurnMenu and registered RunDrawerHost.
// Probe calls EntryView directly, retaining the existing hook-safe entry test pattern.
import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioCheckpoint, StudioClient, StudioEntry, StudioRunView, StudioStreamMode } from "@omega/studio-protocol/client";
import { useEventRead } from "../events/useEventRead.js";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { runFromView } from "../run/run-model.js";
import { StoryColumn, type StoryColumnProps } from "../story/StoryColumn.js";
import { TurnView, type TurnViewProps } from "../story/TurnView.js";
import { EntryView } from "./EntryView.js";
import { MapHead, type MapHeadProps } from "./MapHead.js";
import { RunDrawerHost, type RunDrawerHostProps } from "./run-drawer.js";
import { loadDrawer } from "./drawer-load.test-helpers.js";

const h = vi.hoisted(() => ({ width: 1440, lastRunId: "run-1", navigate: vi.fn(), send: vi.fn(),
  start: vi.fn(), cancel: vi.fn(), continueRun: vi.fn(), refresh: vi.fn() }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("./hooks.js", async (original) => ({
  ...(await original<typeof import("./hooks.js")>()),
  useMediaQuery: (query: string) => query.includes("1280") ? h.width >= 1280 : query.includes("1024") ? h.width >= 1024 : h.width < 600,
  useLoad: (key: string) => key.startsWith("entry:") ? { state: "ready", value: entry } : { state: "loading" }
}));
vi.mock("../connection/ConnectionProvider.js", async (original) => ({
  ...(await original<typeof import("../connection/ConnectionProvider.js")>()),
  useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }), useLive: () => true
}));
vi.mock("../changes/ProjectProvider.js", async (original) => ({
  ...(await original<typeof import("../changes/ProjectProvider.js")>()), useProject: () => ({ project: { threads: { thread: { lastRunId: h.lastRunId } }, runs: {} } })
}));
vi.mock("../drift/DevEvents.js", async (original) => ({ ...(await original<typeof import("../drift/DevEvents.js")>()), useDevState: () => ({ generation: 1 }) }));
vi.mock("../run/useRun.js", () => ({ ACTION_SETTLE_MS: 3_000,
  useRun: () => ({ model: runFromView(selected), gone: undefined, start: h.start, cancel: h.cancel, continueRun: h.continueRun, refresh: h.refresh }) }));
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
// The registered drawer loads its code on first use; this test reads its content, so it is given the component itself.
vi.mock("../compare/compare-drawer.js", async () => ({
  COMPARE_DRAWER_ID: "compare-checkpoints",
  compareDrawer: { id: "compare-checkpoints", label: "Compare saved points", Drawer: (await import("../compare/CompareDrawer.js")).CompareDrawer }
}));
vi.mock("./useModalFocus.js", async (original) => ({
  ...(await original<typeof import("./useModalFocus.js")>()), useModalFocus: () => undefined
}));
vi.mock("../story/StepsGroup.js", () => ({ StepsGroup: () => null }));
vi.mock("../story/RunLineView.js", () => ({ RunLineView: () => null }));
vi.mock("../story/AnswerView.js", () => ({ AnswerView: () => null }));
// Keep the registered Events drawer real; only its stream read is a deterministic fixture.
vi.mock("../events/useEventRead.js", async (original) => ({
  ...(await original<typeof import("../events/useEventRead.js")>()),
  useEventRead: vi.fn((_runId: string | undefined, _modes: readonly StudioStreamMode[]): ReturnType<typeof useEventRead> => ({
    rows: [], dropped: 0, window: undefined, binding: undefined, state: "reading", retry: undefined
  }))
}));
vi.mock("../drift/OlderGraphNote.js", () => ({ OlderGraphNote: () => null }));
vi.mock("./lazy-drawers.js", () => import("./eager-drawers.test-helpers.js"));
vi.mock("../memory/memory-menu.js", async (original) => ({ ...(await original<typeof import("../memory/memory-menu.js")>()), memoryDrawer: (await import("./eager-drawers.test-helpers.js")).memoryDrawer }));
vi.mock("../events/events-menu.js", async (original) => ({ ...(await original<typeof import("../events/events-menu.js")>()), eventsDrawer: (await import("./eager-drawers.test-helpers.js")).eventsDrawer }));
vi.mock("./workspace-actions.js", async (original) => ({
  ...(await original<typeof import("./workspace-actions.js")>()), useWorkspaceActions: () => ({ actions: [
    { id: "stopped-turn", group: "turn", label: "Stopped turn action", select: h.start },
    { id: "stopped-agent", group: "agent", label: "Stopped agent action", select: h.start }
  ], sheet: null })
}));

const connection = { info: { capabilities: ["runs"] },
  call: vi.fn(<T,>(work: (api: Pick<StudioClient, "send">) => Promise<T>) => work({ send: h.send })) };
const at = "2026-11-16T00:00:00Z";
const checkpoint = (id: string, superstep: number): StudioCheckpoint => ({
  id, superstep, phase: "after_superstep", createdAt: at, completedNodeIds: ["counter"],
  scheduledNodeIds: [], nextNodeIds: [], matchedEdgeIds: [], state: { count: superstep + 1 }
});
const first = checkpoint("cp-first", 0), latest = checkpoint("cp-latest", 1);
const view: StudioRunView = {
  id: "run-1", workflowId: "entry", traceId: "trace", entryId: "entry", threadId: "thread", status: "succeeded",
  createdAt: at, updatedAt: at, startedAt: at, endedAt: at, output: null, supersteps: 2, checkpoints: [first, latest], steps: []
};
let entry: StudioEntry;
let selected: StudioRunView;
let menuRunId: string;
let host: ActionHost | undefined;
let tree: ReactElement;
// ActionHost has no DOM: attach minimal focusable nodes to EntryView's real refs before its effects.
// Hidden-pane focus is deliberately ignored, as in the browser; tabStops itself is not mocked.
let mapHidden = true;
let focused: string | undefined;
let timingHasControls = true;
const backFocus = vi.fn(() => { if (!mapHidden) focused = "back"; });
const controlFocus = vi.fn(() => { if (!mapHidden) focused = "drawer-control"; });
const surfaceFocus = vi.fn(() => { if (!mapHidden) focused = "drawer-surface"; });
const firstControl = { tagName: "BUTTON", focus: controlFocus, matches: () => false,
  closest: () => mapHidden ? {} : null, getClientRects: () => mapHidden ? [] : [{}] };
const surface = { tabIndex: 0, focus: surfaceFocus, querySelectorAll: () => timingHasControls ? [firstControl] : [] };
const mapNode = { querySelector: () => surface };
function elements(node: ReactNode): ReactElement<Record<string, unknown> & { children?: ReactNode }>[] {
  return Children.toArray(node).flatMap((child) => isValidElement<Record<string, unknown> & { children?: ReactNode }>(child) ? [child, ...elements(child.props.children)] : []);
}
function propsOf<P>(node: ReactNode, type: unknown): P {
  const found = elements(node).find((element) => element.type === type);
  expect(found).toBeDefined(); return found!.props as P;
}
function Probe() {
  tree = EntryView({ route: { kind: "thread", threadId: "thread", runId: selected.id, xray: 0 }, entryId: "entry", navigate: h.navigate, theme: "light", onThreadChange() {} });
  const story = propsOf<StoryColumnProps>(tree, StoryColumn);
  const map = elements(tree).find((element) => element.props["data-testid"] === "map-pane")!;
  mapHidden = map.props.hidden === true;
  const mapRef = (map as unknown as { ref?: { current: HTMLDivElement | null } | null }).ref;
  if (mapRef != null) mapRef.current = mapNode as unknown as HTMLDivElement;
  const back = propsOf<MapHeadProps>(tree, MapHead).back;
  if (back !== undefined) (back.ref as { current: HTMLButtonElement | null }).current = { focus: backFocus } as unknown as HTMLButtonElement;
  const version: TurnViewProps["version"] = { runId: menuRunId, number: 1, createdMs: Date.parse(at), relation: "as-written", parentNumber: undefined };
  const turn: TurnViewProps = { turn: { number: 1, versions: [version] }, version,
    record: { runId: menuRunId, status: selected.status, view: selected, totals: undefined, decisions: [], live: undefined },
    parent: undefined, agent: "Entry", graph: undefined, selected: true, saysPageStatus: true, atRest: selected.status === "succeeded", last: true,
    level: "answers", setLevel: () => undefined, canRetry: false, selectedNodeId: undefined, link: "http://studio.test/",
    onSelectNode: () => undefined, onWhy: () => undefined, onPickVersion: h.navigate, onRetried: () => undefined, onDecided: () => undefined,
    canOpenRecord: true, primary: { kind: "composer" }, activeDecision: undefined, onChooseDecision: () => undefined, onRetryPlan: () => undefined,
    actions: story.turnActions };
  const drawer = elements(tree).find((element) => element.type === RunDrawerHost);
  return <>
    <TurnView {...turn} />
    {drawer !== undefined && <RunDrawerHost {...drawer.props as unknown as RunDrawerHostProps} />}
  </>;
}
const html = () => renderToStaticMarkup(host!.tree);
const comparison = () => controls(host!.tree, "turn-action-compare-checkpoints");
function openMenu() { click(host!, "turn-menu"); expect(comparison()).toHaveLength(1); }
// The comparison reads (the run list); it never sends, starts or moves the page.
function expectNoRunAction() {
  for (const action of [h.send, h.start, h.cancel, h.continueRun, h.refresh, h.navigate]) expect(action).not.toHaveBeenCalled();
}
beforeAll(() => loadDrawer("thread-history"));
beforeEach(() => {
  vi.clearAllMocks(); h.width = 1440; h.lastRunId = "run-1"; selected = view; menuRunId = view.id;
  mapHidden = true; focused = undefined; timingHasControls = true; surface.tabIndex = 0;
  entry = { id: "entry", label: "Entry", kind: "workflow", source: { module: "./entry.ts", export: "default" }, status: "ready",
    loadError: null, runnable: true, default: true, fingerprint: "sha256:fixture" };
  vi.stubGlobal("window", Object.assign(new EventTarget(), { location: new URL("http://studio.test/"), innerHeight: 900 }));
  vi.stubGlobal("document", new EventTarget());
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("entry checkpoint comparison turn action", () => {
  it("offers one Compare saved points inside the real turn menu, for one checkpoint too (another run can be picked)", () => {
    host = new ActionHost(() => createElement(Probe));
    expect(comparison()).toHaveLength(0); expect(html()).not.toContain("Compare saved points");
    openMenu(); expect(comparison()[0]!.props.children).toContain("Compare saved points");
    expect(controls(host.tree, "turn-action-compare-run-checkpoints")).toHaveLength(1);
    selected = { ...view, checkpoints: [first] }; host.render();
    expect(comparison()).toHaveLength(1);
    selected = view; host.render(); expect(comparison()).toHaveLength(1);
    expectNoRunAction();
  });

  it.each([390, 800, 1440])("opens and closes the registered view-only drawer at %i px without starting a run", (width) => {
    h.width = width; const before = JSON.stringify(selected);
    host = new ActionHost(() => createElement(Probe)); openMenu();
    click(host, "turn-action-compare-checkpoints");
    expect(html()).toContain('role="dialog"'); expect(html()).toContain('aria-label="Compare saved points"');
    expect(html()).not.toContain('role="menu"');
    expect(controls(host.tree, "compare-from-checkpoint")[0]!.props.value).toBe(first.id);
    expect(controls(host.tree, "compare-to-checkpoint")[0]!.props.value).toBe(latest.id);
    expect(propsOf<RunDrawerHostProps>(tree, RunDrawerHost).runId).toBe(selected.id);
    expect(elements(tree).find((element) => element.props["data-testid"] === "map-pane")!.props.hidden).toBe(false);
    expectNoRunAction(); expect(JSON.stringify(selected)).toBe(before);
    click(host, "checkpoint-compare-close"); expect(html()).not.toContain('role="dialog"');
    expect(elements(tree).find((element) => element.props.className === "story-pane")!.props.hidden).toBe(false);
    expectNoRunAction();
  });

  it.each([390, 800])("focuses inside comparison after revealing the map at %i px, never the way back", (width) => {
    h.width = width;
    host = new ActionHost(() => createElement(Probe));
    expect(mapHidden).toBe(true);
    openMenu(); click(host, "turn-action-compare-checkpoints");
    expect(mapHidden).toBe(false);
    expect(controlFocus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
    expect(focused).toBe("drawer-control");
    expect(backFocus).not.toHaveBeenCalled();
    host.render(); expect(controlFocus).toHaveBeenCalledTimes(1);
    click(host, "checkpoint-compare-close");
    expect(mapHidden).toBe(true); expect(backFocus).not.toHaveBeenCalled();
    expectNoRunAction();
  });

  describe.each([390, 800])("Timing opened from the story at %i px", (width) => {
    it.each([true, false])("keeps focus in Timing with controls=%s", (hasControls) => {
      h.width = width; timingHasControls = hasControls;
      host = new ActionHost(() => createElement(Probe));
      const drawers = propsOf<RunDrawerHostProps>(tree, RunDrawerHost).control;
      drawers.openDrawer("trace"); host.render();
      expect(mapHidden).toBe(false);
      expect(focused).toBe(hasControls ? "drawer-control" : "drawer-surface");
      expect(backFocus).not.toHaveBeenCalled();
      if (!hasControls) expect(surface.tabIndex).toBe(-1);
      drawers.close(); host.render(); expect(mapHidden).toBe(true);
      expectNoRunAction();
    });
  });

  it("binds the action to the shown run rather than another turn in the conversation", () => {
    host = new ActionHost(() => createElement(Probe)); openMenu();
    menuRunId = "another-turn"; host.render(); expect(comparison()).toHaveLength(0);
    menuRunId = view.id; host.render(); expect(comparison()).toHaveLength(1);
    click(host, "turn-action-compare-checkpoints");
    expect(controls(host.tree, "compare-to-checkpoint")[0]!.props.value).toBe(latest.id);
    expectNoRunAction();
  });

  it("keeps recorded comparison available read-only even when the entry cannot run and the thread has advanced", () => {
    h.width = 390; h.lastRunId = "run-newer"; entry = { ...entry, runnable: false };
    host = new ActionHost(() => createElement(Probe)); openMenu();
    click(host, "turn-action-compare-checkpoints");
    expect(controls(host.tree, "compare-from-checkpoint")).toHaveLength(1); expectNoRunAction();
  });

  it("offers exactly the six read-only actions for the shown running turn and follows live saved points", () => {
    selected = { ...view, status: "running", endedAt: null };
    host = new ActionHost(() => createElement(Probe)); openMenu();
    // Subagents is the menu's first item (story/TurnMenu.tsx TURN_MENU_FIRST); the rest keep their order.
    const readingActions = [
      ["turn-action-subagents", "Subagents"],
      ["turn-action-compare-checkpoints", "Compare saved points"],
      ["turn-action-compare-run-checkpoints", "Compare checkpoints across runs"],
      ["turn-action-thread-history", "Thread state history"],
      ["turn-action-memory", "Memory"],
      ["turn-action-events", "Events"]
    ] as const;
    expect(elements(host.tree).filter((element) => element.props.role === "menuitem").map((element) => [
      element.props["data-testid"], Children.toArray(element.props.children).filter((child) => typeof child === "string").join("")
    ])).toEqual(readingActions);
    // Subagents shows its shortcut beside the label (subagents/subagent-keys.ts).
    expect(elements(host.tree).find((element) => element.props["data-testid"] === "turn-action-subagents")?.props["aria-keyshortcuts"]).toBe("Alt+S");
    for (const id of ["turn-action-edit-state", "turn-action-stopped-turn", "turn-action-stopped-agent", "turn-copy-answer", "turn-copy-link", "turn-export"]) {
      expect(controls(host.tree, id)).toHaveLength(0);
    }
    menuRunId = "another-turn"; host.render();
    for (const [id] of readingActions) expect(controls(host.tree, id)).toHaveLength(0);
    expect(controls(host.tree, "turn-menu")).toHaveLength(0);
    menuRunId = view.id; host.render(); openMenu();
    click(host, "turn-action-compare-checkpoints");
    expect(controls(host.tree, "compare-to-checkpoint")[0]!.props.value).toBe(latest.id);
    const newer = checkpoint("cp-newest", 2);
    selected = { ...selected, checkpoints: [first, latest, newer] }; host.render();
    expect(controls(host.tree, "compare-to-checkpoint")[0]!.props.value).toBe(newer.id);
    click(host, "checkpoint-compare-close");
    selected = { ...selected, status: "succeeded", endedAt: at }; host.render(); openMenu();
    for (const id of ["turn-action-stopped-turn", "turn-action-stopped-agent", "turn-copy-link", "turn-export"]) {
      expect(controls(host.tree, id)).toHaveLength(1);
    }
    expectNoRunAction();
  });

  it("closes comparison on a run change and opens only the newly shown run's saved points", () => {
    host = new ActionHost(() => createElement(Probe)); openMenu(); click(host, "turn-action-compare-checkpoints");
    expect(controls(host.tree, "compare-from-checkpoint")).toHaveLength(1);
    selected = { ...view, id: "run-2", checkpoints: [checkpoint("other-first", 0), checkpoint("other-latest", 1)] };
    menuRunId = selected.id; host.render(); expect(controls(host.tree, "compare-from-checkpoint")).toHaveLength(0);
    openMenu(); click(host, "turn-action-compare-checkpoints");
    expect(controls(host.tree, "compare-from-checkpoint")[0]!.props.value).toBe("other-first");
    expect(controls(host.tree, "compare-to-checkpoint")[0]!.props.value).toBe("other-latest"); expectNoRunAction();
  });
});

describe("entry thread history turn action", () => {
  const history = () => controls(host!.tree, "turn-action-thread-history");
  it("offers Thread state history for the shown run in the real turn menu and opens its drawer", () => {
    host = new ActionHost(() => createElement(Probe)); openMenu();
    expect(history()).toHaveLength(1); expect(history()[0]!.props.children).toContain("Thread state history");
    menuRunId = "another-turn"; host.render(); expect(history()).toHaveLength(0);
    menuRunId = view.id; host.render(); expect(history()).toHaveLength(1);
    click(host, "turn-action-thread-history");
    // The drawer's frame is there at once; its content is loaded on first use.
    expect(html()).toContain('aria-label="Thread state history"');
    expect(html()).toContain("Loading thread history");
    for (const action of [h.send, h.start, h.cancel, h.continueRun, h.refresh, h.navigate]) expect(action).not.toHaveBeenCalled();
  });
});

describe("entry History tab", () => {
  it("is offered beside Map and Timing for a run with a thread, and opens and closes the same drawer", () => {
    host = new ActionHost(() => createElement(Probe));
    const tab = () => propsOf<MapHeadProps>(tree, MapHead).history;
    expect(tab()).toMatchObject({ shown: false });
    tab()!.toggle(); host.render();
    expect(html()).toContain('aria-label="Thread state history"');
    expect(tab()).toMatchObject({ shown: true });
    tab()!.toggle(); host.render();
    expect(html()).not.toContain('aria-label="Thread state history"');
    expect(tab()).toMatchObject({ shown: false });
  });

  it("is absent for a run without a thread", () => {
    selected = { ...view, threadId: null };
    host = new ActionHost(() => createElement(Probe));
    expect(propsOf<MapHeadProps>(tree, MapHead).history).toBeUndefined();
  });
});

describe("entry memory and events turn actions", () => {
  it("opens the registered Events drawer for the shown running run without mutations", () => {
    selected = { ...view, id: "run-live-events", status: "running", endedAt: null };
    menuRunId = selected.id;
    const before = JSON.stringify(selected);
    host = new ActionHost(() => createElement(Probe)); openMenu();
    expect(useEventRead).not.toHaveBeenCalled();
    click(host, "turn-action-events");
    expect(controls(host.tree, "events-drawer")).toHaveLength(1);
    expect(html()).toContain('aria-label="Events"');
    expect(html()).not.toContain('role="menu"');
    const drawer = propsOf<RunDrawerHostProps>(tree, RunDrawerHost);
    expect(drawer.control.open?.id).toBe("events");
    expect(drawer.runId).toBe("run-live-events");
    expect(useEventRead).toHaveBeenCalledWith("run-live-events", ["events"]);
    expectNoRunAction();
    expect(JSON.stringify(selected)).toBe(before);
  });

  it("offers Memory and Events for the shown run in the real turn menu and opens Memory", () => {
    host = new ActionHost(() => createElement(Probe)); openMenu();
    for (const id of ["turn-action-memory", "turn-action-events"]) expect(controls(host.tree, id)).toHaveLength(1);
    menuRunId = "another-turn"; host.render();
    for (const id of ["turn-action-memory", "turn-action-events"]) expect(controls(host.tree, id)).toHaveLength(0);
    menuRunId = view.id; host.render();
    connection.call.mockReturnValueOnce(new Promise(() => undefined) as never);
    click(host, "turn-action-memory");
    expect(html()).toContain('aria-label="Memory"');
    for (const action of [h.send, h.start, h.cancel, h.continueRun, h.refresh, h.navigate]) expect(action).not.toHaveBeenCalled();
  });
});
