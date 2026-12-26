// What a route selects on an entry's screen, and how each action moves it: one concern, pure. The one side
// panel (UX spec §0.1, §3.2) follows the URL: a node opens the node panel, a step with the State or Diff tab
// opens the step panel, and before a run the input shows unless it was closed. Closing a panel keeps the
// step, so the canvas still shows the edges taken up to it.

import type { PanelSelection } from "../app/registry.js";
import { STEP_TABS, type GraphRoute, type PanelTab } from "./routes.js";

export interface PanelInputs {
  /** A run is selected (it may still be loading). */
  readonly hasRun: boolean;
  readonly readOnly: boolean;
  /** The input panel was not closed (it shows only before a run). */
  readonly inputOpen: boolean;
  readonly stepCount: number;
}

export function panelFor(route: GraphRoute, inputs: PanelInputs): PanelSelection | undefined {
  // The fork takeover: edit `node`'s output at `step` and fork, or (no node) replay from `step`.
  if (route.tab === "fork" && inputs.hasRun) {
    return { kind: "fork", index: route.step === undefined ? Math.max(0, inputs.stepCount - 1) : route.step - 1, nodeId: route.nodeId };
  }
  if (route.nodeId !== undefined) return { kind: "node", nodeId: route.nodeId };
  if (route.tab === "decision" && inputs.hasRun) return { kind: "decision" };
  if (route.tab !== undefined && STEP_TABS.has(route.tab) && inputs.hasRun) {
    return { kind: "step", index: route.step === undefined ? Math.max(0, inputs.stepCount - 1) : route.step - 1 };
  }
  return !inputs.hasRun && !inputs.readOnly && inputs.inputOpen ? { kind: "input" } : undefined;
}

const nodeTab = (tab: PanelTab | undefined) => (tab !== undefined && !STEP_TABS.has(tab) && tab !== "decision" ? tab : undefined);
const stepTab = (tab: PanelTab | undefined) => (tab !== undefined && STEP_TABS.has(tab) ? tab : undefined);

/**
 * A node picked on the canvas or with j/k: its panel opens on the node tab already chosen (Output first). While an
 * output is edited for a fork, the picked node's output is edited instead (at the same step); a replay gives way to it.
 */
export function withNode<R extends GraphRoute>(route: R, nodeId: string): R {
  if (route.tab === "fork" && route.nodeId === undefined) return { ...route, nodeId, pass: undefined, tab: undefined };
  return { ...route, nodeId, pass: undefined, tab: nodeTab(route.tab) };
}

/**
 * A node picked at one run of it (a story row, Why?, a Timing row): at the step that shows that run (`step`, 1-based;
 * undefined for its newest run), never at a step an earlier pick left, which shows another run of it, or none.
 */
export function withNodeAt<R extends GraphRoute>(route: R, nodeId: string, step: number | undefined, pass?: number): R {
  const next = withNode({ ...route, step }, nodeId);
  return pass === undefined ? next : { ...next, pass };
}

/** A dot of the step strip: its panel opens on State, or on Diff when Diff was chosen; a replay moves to that step. */
export function withStepPanel<R extends GraphRoute>(route: R, index: number): R {
  if (route.tab === "fork" && route.nodeId === undefined) return { ...route, step: index + 1 };
  return { ...route, step: index + 1, pass: undefined, nodeId: undefined, tab: stepTab(route.tab) ?? "state" };
}

/** The fork takeover at a step (1-based in the URL): edit `nodeId`'s output there and fork, or, without one, replay from it. */
export function withFork<R extends GraphRoute>(route: R, index: number, nodeId: string | undefined): R {
  return { ...route, step: index + 1, pass: undefined, nodeId, tab: "fork" };
}

/** [ ] Home End: the step moves and whatever panel is open follows it. */
export function withStep<R extends GraphRoute>(route: R, index: number): R {
  return { ...route, step: index + 1 };
}

export function withTab<R extends GraphRoute>(route: R, tab: PanelTab): R {
  return { ...route, tab };
}

/** Esc or ×: the panel closes; the step stays selected. */
export function withoutPanel<R extends GraphRoute>(route: R): R {
  return { ...route, pass: undefined, nodeId: undefined, tab: undefined };
}

/** The node the arrow keys move to from `current` along `order`, wrapping at both ends. */
export function stepNodeId(order: readonly string[], current: string | undefined, move: "next" | "previous"): string | undefined {
  return order[((current === undefined ? -1 : order.indexOf(current)) + (move === "next" ? 1 : -1) + order.length) % order.length];
}
