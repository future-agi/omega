// The page's seam: side panels, drawers, ⋯ menu items and run stream reducers. A feature adds one
// registration line here and keeps its code in its own folder. A list that is empty draws nothing: the ⋯
// menu is absent until something is in it (no teasers).

import { createElement, Suspense, type ComponentType } from "react"; import { lazyPart } from "./lazy-part.js";
import { eventsDrawer, eventsMenuItem } from "../events/events-menu.js";
import { keyedStoreDrawer, keyedStoreMenuItem, memoryDrawer, memoryMenuItem } from "../memory/memory-menu.js";
import { evaluatorsDrawer, evaluatorsMenuItem } from "../evaluators/evaluators-menu.js";
import { runsDrawer, runsMenuItem } from "../runs/runs-menu.js";
import { reviewDrawer, reviewMenuItem, addToQueueDrawer, addToQueueMenuItem } from "../annotation-queues/registrations.js";
import { InputPanel } from "../input/InputPanel.js";
import { LazyDecisionPanel as DecisionPanel } from "../interrupts/lazy-decision-panel.js";
import { LazyForkPanel } from "../fork/lazy-fork-panel.js";
import type { PanelTab } from "../router/routes.js";
import { applyRunEvent, type RunModel } from "../run/run-model.js";
import { auditDrawer, auditMenuItem } from "../receipts/audit-menu.js";
import { traceDrawer, traceMenuItem } from "../calls/trace-menu.js";
import { outputDrawer } from "../output/output-menu.js";
import { subagentsDrawer, subagentsMenuItem } from "../subagents/subagents-menu.js";
import { compareCheckpointsMenuItem, compareRunCheckpointsMenuItem, copyAsCodeMenuItem, editStateMenuItem, runAgainMenuItem, runOptionsMenuItem, threadHistoryMenuItem } from "../run-options/menu-items.js";
import { threadHistoryDrawer } from "../threads/thread-history-menu.js";
import { compareDrawer } from "../compare/compare-drawer.js";
import { checkpointCompareDrawer } from "../compare/checkpoint-compare-menu.js";
import { snippetDrawer } from "../run-options/snippet-menu.js";
import { editStateDrawer } from "../run-options/edit-state-menu.js";
import { StepPanel } from "../state/StepPanel.js";
import type { RunStreamEvent } from "../stream/frames.js";
import { TeamAgentAbout } from "../team/TeamAgentAbout.js";
import { ChatScreen } from "../chat/ChatScreen.js";
import type { StudioGraphDocument, StudioGraphNode } from "@omega/studio-protocol/client";
import type { EntryViewProps } from "./EntryView.js";

/** What the one side panel is showing. */
export type PanelSelection =
  | { readonly kind: "input" }
  | { readonly kind: "node"; readonly nodeId: string }
  | { readonly kind: "step"; readonly index: number }
  | { readonly kind: "decision" }
  | { readonly kind: "fork"; readonly index: number; readonly nodeId: string | undefined };

export interface PanelProps {
  readonly selection: PanelSelection;
  readonly entryId: string;
  readonly graph: StudioGraphDocument | undefined;
  /** The selected run's id; `run` stays undefined until it has been read. */
  readonly runId: string | undefined;
  readonly run: RunModel | undefined;
  /** The step selected in the strip (its index), or undefined for the latest. */
  readonly stepIndex: number | undefined;
  /** The panel tab the URL names, if any. */
  readonly tab: PanelTab | undefined;
  readonly selectTab: (tab: PanelTab) => void;
  /** Moves the step panel to another step (its index). */
  readonly selectStep?: (index: number) => void;
  /** No run actions (an entry that cannot run). */
  readonly readOnly: boolean;
  readonly onRun: (input: unknown) => void;
  /** One secondary line under Run when the run differs from the default (a stateless run). */
  readonly runNote: string | undefined;
  readonly close: () => void;
  /** Something the panel did changed the run (a decision): read it again. */
  readonly onRunChanged?: () => void;
  /** Opens the fork takeover at a step (its index): edit `nodeId`'s output there and fork, or, without one, replay. */
  readonly openFork?: (index: number, nodeId: string | undefined) => void;
  /** Opens another run (a fork or replay just started, or the run one came from), on its thread when it has one; `at` selects a node's tab. */
  readonly openRun?: (runId: string, threadId: string | null, at?: { readonly nodeId: string; readonly tab: PanelTab }) => void;
}

export interface PanelRegistration {
  readonly kind: PanelSelection["kind"];
  readonly Panel: ComponentType<PanelProps>;
}

/** What a drawer opened from the run's ⋯ menu is given. */
export interface DrawerProps {
  readonly close: () => void;
  readonly entryId: string;
  readonly runId: string | undefined;
  /** The run as the page shows it now (the header's status, each node's), so a drawer can follow it; undefined before a run. */
  readonly run: RunModel | undefined;
  readonly threadId: string | undefined;
  /** What to show first (a receipt id), when the drawer was asked for from elsewhere on the page. */
  readonly focus: string | undefined;
  /** The entry's graph as the page read it, for the steps' declared labels; undefined where the page has none. */
  readonly graph?: StudioGraphDocument | undefined;
  /** Opened by the page itself (PageDrawers.tsx), which can be over a sheet: it takes the keyboard as a sheet does. */
  readonly over?: boolean | undefined;
}

export interface DrawerRegistration {
  readonly id: string;
  readonly label: string;
  readonly Drawer: ComponentType<DrawerProps>;
}

/** What a ⋯ menu item can do when chosen. */
export interface MenuContext {
  readonly run: RunModel | undefined;
  /** Opens a registered drawer (`focus`: what it shows first). */
  openDrawer(id: string, focus?: string): void;
  openRunOptions(): void;
  runAgain(): void;
}

export interface MenuItemRegistration {
  readonly id: string;
  readonly label: string;
  /** Thread-bound writes require the project stream's newest run; absent while that thread is unknown. */
  /** `threadIdle`: no run of the run's thread is executing or waiting to start. */
  readonly available: (run: RunModel | undefined, lastRunId?: string | null, threadIdle?: boolean) => boolean;
  readonly select: (context: MenuContext) => void;
  /** It only shows something (a drawer) and starts nothing, so it is offered even where nothing can run. */
  readonly viewOnly?: boolean;
  /** The key that does the same, shown beside the label ("Alt+S"), as a turn action's `key`. */
  readonly key?: string;
}

export type StreamReducer = (model: RunModel, event: RunStreamEvent) => RunModel;

export const STUDIO_PANELS: readonly PanelRegistration[] = [
  { kind: "input", Panel: InputPanel },
  { kind: "step", Panel: StepPanel },
  { kind: "decision", Panel: DecisionPanel },
  { kind: "fork", Panel: LazyForkPanel }
];

export const STUDIO_DRAWERS: readonly DrawerRegistration[] = [
  eventsDrawer,
  memoryDrawer,
  evaluatorsDrawer,
  runsDrawer,
  auditDrawer,
  traceDrawer,
  outputDrawer,
  subagentsDrawer,
  snippetDrawer,
  compareDrawer,
  checkpointCompareDrawer,
  threadHistoryDrawer,
  editStateDrawer,
  keyedStoreDrawer,
  reviewDrawer,
  addToQueueDrawer
];

export const STUDIO_MENU_ITEMS: readonly MenuItemRegistration[] = [
  eventsMenuItem,
  memoryMenuItem,
  evaluatorsMenuItem,
  runsMenuItem,
  auditMenuItem,
  traceMenuItem,
  subagentsMenuItem,
  copyAsCodeMenuItem,
  compareCheckpointsMenuItem,
  compareRunCheckpointsMenuItem,
  threadHistoryMenuItem,
  runOptionsMenuItem,
  runAgainMenuItem,
  editStateMenuItem,
  keyedStoreMenuItem,
  reviewMenuItem,
  addToQueueMenuItem
];

export const STUDIO_STREAM_REDUCERS: readonly StreamReducer[] = [applyRunEvent];

/** A screen of its own for an entry kind not drawn as a graph; every other kind gets the graph screen (EntryView). */
export interface EntryScreenRegistration {
  readonly kind: string;
  readonly Screen: ComponentType<EntryViewProps>;
}

export type LazyEntryScreen = ComponentType<EntryViewProps> & {
  /** Loads the screen's code and gives the screen it renders. */
  readonly load: () => Promise<ComponentType<EntryViewProps>>;
};

/** A screen whose code loads when an entry of its kind first opens: the page's first load leaves it out. */
function lazyScreen(load: () => Promise<ComponentType<EntryViewProps>>): LazyEntryScreen {
  const Loaded = lazyPart("This agent's page", load);
  return Object.assign(function LazyScreen(props: EntryViewProps) {
    return createElement(Suspense, { fallback: createElement("main", { className: "home", "aria-busy": "true" }, createElement("h1", { className: "sr-only" }, "Agent"), createElement("p", { className: "muted" }, "Opening the agent…")) }, createElement(Loaded, props));
  }, { load });
}
const TreeScreen = lazyScreen(async () => (await import("../tree/TreeEntryView.js")).TreeEntryView);
const SocietyScreen = lazyScreen(async () => (await import("../society/SocietyEntryView.js")).SocietyEntryView);
const BridgeScreen = lazyScreen(async () => (await import("../chat/BridgeChatScreen.js")).BridgeChatScreen);

export const STUDIO_ENTRY_SCREENS: readonly EntryScreenRegistration[] = [
  { kind: "tree", Screen: TreeScreen },
  { kind: "society", Screen: SocietyScreen },
  { kind: "agent", Screen: ChatScreen },
  { kind: "omega-agent", Screen: ChatScreen },
  { kind: "bridge", Screen: BridgeScreen }
];

export function reduceRunEvent(model: RunModel, event: RunStreamEvent): RunModel {
  return STUDIO_STREAM_REDUCERS.reduce((current, reducer) => reducer(current, event), model);
}

// The layers drawn inside the graph canvas are registered beside it (graph/canvas-layers.ts): the map's code, with React
// Flow, is a chunk of its own that loads after the page's first load, and a layer registered here would bring it back.

/** A section a node's About tab adds under its declared facts (each draws nothing for a node it does not concern). */
export interface NodeAboutSectionRegistration {
  readonly id: string;
  readonly Section: ComponentType<{ readonly node: StudioGraphNode; readonly graph: StudioGraphDocument }>;
}

export const STUDIO_NODE_ABOUT_SECTIONS: readonly NodeAboutSectionRegistration[] = [
  { id: "team-agent", Section: TeamAgentAbout }
];
