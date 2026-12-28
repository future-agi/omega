// The steps a cut-off run was at when omega dev, or the worker that ran it, went away (one concern, pure). Continue starts
// each from its beginning: what it had already done outside the run is not known, and is done a second time.

import type { StudioGraphDocument, StudioRunView } from "@omega/studio-protocol/client";
import { nodeTitle } from "../story/step-rows.js";
import { statusesFromView } from "./run-model.js";

export interface CutOffStep {
  readonly id: string;
  readonly name: string;
  /** Whether it can do something outside the run: a step that only reads the run's own state, or waits, cannot. */
  readonly acts: boolean;
  /**
   * Whether a journal keeps its calls from being sent again: an agent's or a tool's step of a run that was cut off hard. After an
   * ordinary stop, which closes the run with a "failed" checkpoint, Continue runs it under a new number and the journal does not
   * know the call.
   */
  readonly journaled: boolean;
}

/**
 * Whether the calls of an entry's agent and tool steps are kept in a journal, so that one with an unknown outcome is not sent again:
 * what the server says of the entry (`toolJournal`; "none" is no), else what omega serve does by itself.
 */
export function keepsCalls(entry: object | undefined, server: string | undefined): boolean {
  const said: unknown =
    entry !== undefined && Object.hasOwn(entry, "toolJournal")
      ? (entry as { readonly toolJournal?: unknown }).toolJournal
      : undefined;
  return typeof said === "string" ? said !== "none" : server === "omega serve";
}

/** The kinds of step that run no code or model of the project that could reach outside. */
const STAYS_INSIDE: ReadonlySet<string> = new Set([
  "input",
  "decision",
  "wait",
  "approval",
  "output",
]);

/**
 * What Continue starts with: the steps its newest checkpoint was about to run, whether or not they had run before (a loop
 * goes round to a step that is done). A checkpoint that closed the run as "failed" names none, and an ordinary stop can
 * leave one, so the one before it counts; a "finished" one leaves nothing to run. Without any, the steps the server closed
 * with the run.
 */
function startsWith(view: StudioRunView): readonly string[] {
  const from = [...view.checkpoints].reverse().find((item) => item.phase !== "failed");
  if (from?.phase === "finished") return [];
  if (from !== undefined && from.nextNodeIds.length > 0) return [...new Set(from.nextNodeIds)];
  const statuses = statusesFromView(view);
  return Object.keys(statuses).filter((id) => statuses[id] === "interrupted");
}

/**
 * The steps Continue starts again in a run that was cut off; none for a run that was not. A step the graph does not know is
 * Studio's own record of a whole graph, not a step of it: it is left out, and alone it stands for a step without a name.
 */
export function cutOffSteps(
  view: StudioRunView | undefined,
  graph: StudioGraphDocument | undefined,
): readonly CutOffStep[] {
  if (view?.status !== "interrupted") return [];
  const ids = startsWith(view);
  const closed = view.checkpoints.at(-1)?.phase === "failed";
  const known =
    graph === undefined ? ids : ids.filter((id) => graph.nodes.some((node) => node.id === id));
  if (known.length === 0 && ids.length > 0) return [{ id: "", name: "", acts: true, journaled: false }];
  return known.map((id) => {
    const kind = graph?.nodes.find((node) => node.id === id)?.kind;
    return {
      id,
      name: nodeTitle(graph, id),
      acts: kind === undefined || !STAYS_INSIDE.has(kind),
      journaled: !closed && (kind === "agent" || kind === "tool"),
    };
  });
}

/** "Pay Ben", "Pay Ben and Pay Cleo", "Pay Ben, Pay Cleo and 3 more". */
export function stepNames(steps: readonly Pick<CutOffStep, "name">[]): string {
  const names = steps.map((step) => step.name).filter((name) => name !== "");
  if (names.length <= 1) return names[0] ?? "";
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return names.length === 3
    ? `${names[0]}, ${names[1]} and ${names[2]}`
    : `${names[0]}, ${names[1]} and ${names.length - 2} more`;
}
