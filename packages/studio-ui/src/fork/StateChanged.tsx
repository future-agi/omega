// The values a state edit changed, on the run that continues from it, in labels: "State changed: content at Research, now
// holds name, value · read by Final" for a node's output, "State changed: log, now a list of 3 items" for a shared channel
// (the value its reducer gave); the whole value one hover away and in the comparison. Read by comparing the parent's
// checkpoint the fork started from with the new run's checkpoint at the same step.

import { useEffect, useState, type ReactElement } from "react";
import type { StudioCheckpoint, StudioRunView } from "@omega/studio-protocol/client";
import { useOptionalConnection } from "../connection/ConnectionProvider.js";
import type { CheckpointPair } from "../router/routes.js";
import { placeOf, secretValue } from "./fork-name.js";
import { useStepName } from "./StepNames.js";
import { isRecord, own } from "../util/shared-guards.js";

export interface StateChange {
  readonly key: string; readonly value: unknown;
  /** The later steps whose recorded input holds this key with its new value; absent when no record shows one. */
  readonly readBy?: readonly string[];
}

const SHOWN = 3, LONGEST = 120;

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Each key of `after` whose value differs from `before`, named under `prefix`; a whole value when either is not an object. */
function differences(prefix: string | undefined, before: unknown, after: unknown): StateChange[] {
  if (!isRecord(before) || !isRecord(after)) return same(before, after) || prefix === undefined ? [] : [{ key: prefix, value: after }];
  const name = (key: string) => (prefix === undefined ? key : `${prefix}.${key}`);
  return [...new Set([...Object.keys(after), ...Object.keys(before)])]
    .filter((key) => !same(own(before, key), own(after, key)))
    .map((key) => ({ key: name(key), value: own(after, key) }));
}

type ForkChild = Pick<StudioRunView, "lineage" | "checkpoints"> & Partial<Pick<StudioRunView, "steps">>;

/** The fork's two points: the parent's checkpoint it started from, and its own checkpoint at that step (the edit). */
export function forkPoints(child: ForkChild, parent: Pick<StudioRunView, "checkpoints"> | undefined) {
  const lineage = child.lineage;
  if (lineage === undefined || lineage.relation !== "fork" || lineage.parentCheckpointId === null || parent === undefined) return undefined;
  const before = parent.checkpoints.find((item) => item.id === lineage.parentCheckpointId);
  const after = before === undefined ? undefined
    : child.checkpoints.find((item: StudioCheckpoint) => item.phase === "after_superstep" && item.superstep === before.superstep);
  return before === undefined || after === undefined ? undefined : { lineage, before, after };
}

/** What a fork's edit changed: the edited nodes' output keys, then the shared channels. Empty for any other run. */
export function stateChanges(child: ForkChild, parent: Pick<StudioRunView, "checkpoints"> | undefined): StateChange[] {
  const points = forkPoints(child, parent);
  if (points === undefined) return [];
  const { lineage, before, after } = points;
  const nodes = lineage.editedNodeIds.flatMap((nodeId) =>
    differences(nodeId, own(own(before.state, "nodes"), nodeId), own(own(after.state, "nodes"), nodeId)));
  return [...nodes, ...differences(undefined, own(before.state, "state") ?? {}, own(after.state, "state") ?? {})]
    .map((change) => withReaders(change, child.steps ?? [], before.superstep));
}

/**
 * Adds the later steps (after the edit's step) whose recorded input is an object holding the edited key, last name of its path, with the
 * value it now has. A step whose input does not show the key, or shows another value, is not named: the record is the only evidence.
 */
function withReaders(change: StateChange, steps: readonly StudioRunView["steps"][number][], editedSuperstep: number): StateChange {
  if (change.value === undefined) return change;
  const readBy = [...new Set(steps.filter((step) => reads(step, change, editedSuperstep)).map((step) => step.nodeId))];
  return readBy.length === 0 ? change : { ...change, readBy };
}

type StepRead = Pick<StudioRunView["steps"][number], "superstep" | "input">;

/** A step after the edit whose recorded input holds the changed key (the last name of its path) with its new value. */
function reads(step: StepRead, change: StateChange, editedSuperstep: number): boolean {
  const name = change.key.slice(change.key.lastIndexOf(".") + 1);
  return change.value !== undefined && step.superstep > editedSuperstep && isRecord(step.input)
    && Object.hasOwn(step.input, name) && same(own(step.input, name), change.value);
}

export function valueWords(value: unknown): string {
  const text = value === undefined ? "(removed)" : JSON.stringify(value);
  return text.length > LONGEST ? `${text.slice(0, LONGEST - 1)}…` : text;
}

/** The fork's edit as a pair the compare drawer opens: the parent's point, then the fork's own at that step. */
export function forkPair(child: ForkChild & Pick<StudioRunView, "id">, parent: Pick<StudioRunView, "id" | "checkpoints"> | undefined): CheckpointPair | undefined {
  const points = forkPoints(child, parent);
  return points === undefined || parent === undefined ? undefined
    : { left: { runId: parent.id, checkpointId: points.before.id }, right: { runId: child.id, checkpointId: points.after.id } };
}

type ForkView = Pick<StudioRunView, "id" | "lineage" | "checkpoints"> & Partial<Pick<StudioRunView, "steps">>;

/** A fork's changed values and its edit's pair, once the run it came from is read through `live`; nothing for any other run. */
export function useForkChanges(view: ForkView | undefined, live: ReturnType<typeof useOptionalConnection>): {
  readonly changes: StateChange[]; readonly pair: CheckpointPair | undefined;
  /** The changed value a step's record shows it read, if any. */
  readonly readBy: (step: StepRead) => StateChange | undefined;
  /** The state at the saved point the fork started from (before its edit). */
  readonly before?: unknown;
} {
  const parentId = view?.lineage?.relation === "fork" && view.lineage.parentCheckpointId !== null ? view.lineage.parentRunId : undefined;
  const [parent, setParent] = useState<{ readonly id: string; readonly view: StudioRunView }>();
  const ready = parentId !== undefined && live?.gate.kind === "ready";
  useEffect(() => {
    if (live === undefined || !ready || parentId === undefined) return;
    let active = true;
    live.connection.call((api) => api.getRun(parentId)).then((read) => { if (active) setParent({ id: parentId, view: read }); }, () => undefined);
    return () => { active = false; };
  }, [live?.connection, live?.epoch, ready, parentId]);
  const read = parent?.id === parentId ? parent?.view : undefined;
  const points = view === undefined ? undefined : forkPoints(view, read);
  if (view === undefined || points === undefined) return { changes: [], pair: undefined, readBy: () => undefined };
  const changes = stateChanges(view, read);
  return { changes, pair: forkPair(view, read), readBy: (step) => changes.find((change) => reads(step, change, points.before.superstep)), before: points.before.state };
}

/**
 * A new value in a few words, never raw JSON: a short text, number or yes/no as it reads; an object by its fields
 * ("name, value"), a list by its length. Its whole value stays one hover away (the line's title) and in the comparison.
 * A credential-shaped value, or any value of a field named like a secret (`field`: api_key, token, password), is said
 * "now changed", never shown.
 */
export function newValueWords(value: unknown, field?: string): string {
  if (value === undefined) return "removed";
  if (value === null) return "cleared";
  if (secretValue(field ?? "", value)) return "now changed";
  if (typeof value === "string") return `now “${value.length > 40 ? `${value.slice(0, 39)}…` : value}”`;
  if (typeof value === "number" || typeof value === "boolean") return `now ${String(value)}`;
  if (Array.isArray(value)) return `now a list of ${value.length} ${value.length === 1 ? "item" : "items"}`;
  const keys = isRecord(value) ? Object.keys(value) : [];
  return keys.length === 0 ? "now empty" : `now holds ${keys.length > 3 ? `${keys.slice(0, 3).join(", ")} +${keys.length - 3} more` : keys.join(", ")}`;
}

/** Where a See what changed link goes, for its accessible name. */
export const SEE_CHANGE_LABEL = "See what changed: compare with the run it came from";

/**
 * The lines on a forked run: none while its parent is being read, and none when the edit changed no value. A line a later
 * step read offers See what changed, which opens the comparison with the run it came from (`onCompare`).
 */
export function StateChanged({ view, onCompare, comparing = false, controls }: {
  readonly view: ForkView;
  /** Shows or hides the comparison; absent when the link has nothing to open (the ⋯ shows it already). */
  readonly onCompare?: (() => void) | undefined;
  /** The comparison it opened is shown: the link hides it again. */
  readonly comparing?: boolean;
  /** The comparison's element id. */
  readonly controls?: string | undefined;
}): ReactElement | null {
  // The note also renders on its own (no connection): it then shows no lines.
  const { changes } = useForkChanges(view, useOptionalConnection());
  const stepName = useStepName();
  if (changes.length === 0) return null;
  // One See what changed, on the first line a later step read: the comparison shows every change.
  const linked = onCompare === undefined ? undefined : changes.slice(0, SHOWN).find((change) => change.readBy !== undefined)?.key;
  const edited = view.lineage?.editedNodeIds ?? [];
  return <>
    {changes.slice(0, SHOWN).map((change) => (
      <p key={change.key} className="lineage-state" data-testid="state-changed" title={change.value === undefined || secretValue(placeOf(change, edited).field, change.value) ? undefined : JSON.stringify(change.value)}>
        <ChangeWords change={change} edited={edited} />
        {change.readBy !== undefined && <> · read by {change.readBy.map(stepName).join(", ")}</>}
        {/* A no-break space keeps the dot with the link: a line that wraps does not end in " · ". */}
        {change.key === linked && <>{" ·\u00a0"}<button type="button" className="link-button" data-testid="state-changed-compare"
          aria-label={comparing ? "Hide the comparison with the run it came from" : SEE_CHANGE_LABEL} aria-expanded={comparing} aria-controls={controls}
          onClick={onCompare}>{comparing ? "Hide what changed" : "See what changed"}</button></>}
      </p>
    ))}
    {changes.length > SHOWN && <p className="lineage-state quiet">and {changes.length - SHOWN} more changed values</p>}
  </>;
}

/** "State changed: content at Research, now holds name, value": the field and its step by their labels. */
function ChangeWords({ change, edited }: { readonly change: StateChange; readonly edited: readonly string[] }): ReactElement {
  const stepName = useStepName();
  const place = placeOf(change, edited);
  return <>State changed: <strong>{place.field}</strong>{place.step === undefined ? "" : ` at ${stepName(place.step)}`}, {newValueWords(change.value, place.field)}</>;
}
