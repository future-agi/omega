import type { StudioRunView } from "@omega/studio-protocol/client";
import { recordOrigin } from "../fork/lineage.js";
import { runVersionName, type ForkEdit } from "../fork/fork-name.js";
import { jsonEqual, type Json } from "../state/json-patch.js";
import { humanNode } from "../threads/history-words.js";

type Step = StudioRunView["steps"][number];
export interface RunComparison {
  readonly nodeId: string; readonly occurrence: number;
  readonly kind: "unchanged" | "changed" | "only-child" | "only-parent";
  readonly kept: boolean; readonly before: Json | undefined; readonly after: Json | undefined;
  readonly changedKeys: readonly string[];
  /** What the step was given on each side, and whether that differs (a fork whose input was edited). */
  readonly beforeInput: Json | undefined; readonly afterInput: Json | undefined; readonly inputChanged: boolean;
}
const output = (step: Step | undefined): Json | undefined => step !== undefined && Object.hasOwn(step, "output") ? step.output as Json : undefined;
const given = (step: Step | undefined): Json | undefined => step !== undefined && Object.hasOwn(step, "input") ? step.input as Json : undefined;
const equal = (a: Json | undefined, b: Json | undefined): boolean => a === b || (a !== undefined && b !== undefined && jsonEqual(a, b));
const object = (value: Json | undefined): Readonly<Record<string, Json>> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Readonly<Record<string, Json>> : {};
const own = (value: Readonly<Record<string, Json>>, key: string) => Object.hasOwn(value, key) ? value[key] : undefined;
/**
 * Each node's records in order, numbered per node. A waiting record that the same node ran again after (the answer that
 * resumed it) is one step with that run, as the map and the story show it (story/step-rows.ts), so it is left out.
 */
function occurrences(view: StudioRunView) {
  const counts = new Map<string, number>();
  const shown = view.steps.filter((step, index) => step.status !== "waiting" || !view.steps.slice(index + 1).some((later) => later.nodeId === step.nodeId));
  return new Map(shown.map((step) => {
    const occurrence = (counts.get(step.nodeId) ?? 0) + 1;
    counts.set(step.nodeId, occurrence);
    return [JSON.stringify([step.nodeId, occurrence]), { step, occurrence }] as const;
  }));
}

/** Pair each node's nth record, independent of routing, superstep shifts and object key order. */
export function compareRuns(parent: StudioRunView, child: StudioRunView): readonly RunComparison[] {
  const before = occurrences(parent), after = occurrences(child);
  return [...new Set([...after.keys(), ...before.keys()])].map((key): RunComparison => {
    const previous = before.get(key), current = after.get(key);
    const item = current ?? previous!;
    const a = output(previous?.step), b = output(current?.step), left = object(a), right = object(b);
    const inputA = given(previous?.step), inputB = given(current?.step);
    const inputChanged = previous !== undefined && current !== undefined && !equal(inputA, inputB);
    return {
      nodeId: item.step.nodeId, occurrence: item.occurrence, beforeInput: inputA, afterInput: inputB, inputChanged,
      kind: previous === undefined ? "only-child" : current === undefined ? "only-parent" : equal(a, b) && !inputChanged ? "unchanged" : "changed",
      kept: current !== undefined && recordOrigin(child.lineage, current.step) === "inherited", before: a, after: b,
      changedKeys: [...new Set([...Object.keys(left), ...Object.keys(right)])].filter((name) => !equal(own(left, name), own(right, name)))
    };
  });
}

/** Each row's step as the comparison says it: its name, "(2)" for a later run of it, its id beside a name two steps share. */
export function rowNames(rows: readonly RunComparison[], name: (nodeId: string) => string = humanNode): readonly string[] {
  const used = new Set<string>();
  return rows.map((row) => {
    const base = `${name(row.nodeId)}${row.occurrence > 1 ? ` (${row.occurrence})` : ""}`;
    const key = used.has(base) ? `${base} [${row.nodeId}]` : base;
    used.add(key);
    return key;
  });
}

/** The two runs as one value each, keyed by the step's name, for the compare panel: a step that ran on one side only is missing on the other. */
export function comparedValues(rows: readonly RunComparison[], name: (nodeId: string) => string = humanNode): { readonly before: Record<string, Json>; readonly after: Record<string, Json> } {
  const before: Record<string, Json> = {}, after: Record<string, Json> = {};
  const keys = rowNames(rows, name);
  for (const [index, row] of rows.entries()) {
    const key = keys[index]!;
    const side = (present: boolean, input: Json | undefined, out: Json | undefined): Json => {
      const value: Record<string, Json> = {};
      if (present && input !== undefined && input !== null) value["input"] = input;
      if (present && out !== undefined) value["output"] = out;
      return value;
    };
    if (row.kind !== "only-child") Object.defineProperty(before, key, { value: side(true, row.beforeInput, row.before), enumerable: true, writable: true, configurable: true });
    if (row.kind !== "only-parent") Object.defineProperty(after, key, { value: side(true, row.afterInput, row.after), enumerable: true, writable: true, configurable: true });
  }
  return { before, after };
}

/** What the original run is called wherever two runs are compared. */
export const ORIGINAL_NAME = "Original";

/**
 * The fork's name, as the versions switcher says it (fork-name.ts): what its edit changed ("Fork: next changed at Route",
 * from forkEdits), else the steps it edited ("Fork: edited at Route"); a replay by the step it started from.
 */
export function forkName(lineage: StudioRunView["lineage"], edits: readonly ForkEdit[] = [], unchanged = false, parentNumber?: number, stepName?: (id: string) => string): string {
  if (lineage === undefined) return "Fork";
  return runVersionName({ relation: lineage.relation, editedNodeIds: lineage.editedNodeIds, fromStep: lineage.parentStep, edits, unchanged, parentNumber, stepName });
}
