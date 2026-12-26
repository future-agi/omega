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
  /** An agent's step: the one kind whose calls a journal keeps from being sent again. */
  readonly agent: boolean;
}

/**
 * Whether the calls of an entry's agent steps are kept in a journal, so that one with an unknown outcome is not sent again:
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

/** The steps at work when the run was cut off, in the order the run reached them; none for a run that was not. */
export function cutOffSteps(
  view: StudioRunView | undefined,
  graph: StudioGraphDocument | undefined,
): readonly CutOffStep[] {
  if (view?.status !== "interrupted") return [];
  const statuses = statusesFromView(view);
  return Object.keys(statuses)
    .filter((id) => statuses[id] === "interrupted")
    .map((id) => {
      const kind = graph?.nodes.find((node) => node.id === id)?.kind;
      return {
        id,
        name: nodeTitle(graph, id),
        acts: kind === undefined || !STAYS_INSIDE.has(kind),
        agent: kind === "agent",
      };
    });
}

/** "Pay Ben", "Pay Ben and Pay Cleo", "Pay Ben, Pay Cleo and 3 more". */
export function stepNames(steps: readonly Pick<CutOffStep, "name">[]): string {
  const names = steps.map((step) => step.name);
  if (names.length <= 1) return names[0] ?? "";
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return names.length === 3
    ? `${names[0]}, ${names[1]} and ${names[2]}`
    : `${names[0]}, ${names[1]} and ${names.length - 2} more`;
}
