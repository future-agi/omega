// What a branch's row in the conversations list calls it: the one name it goes by everywhere (fork/fork-name.ts), "Fork:
// content changed at Research". The fork's record and the run it came from are read once for a branch the list shows (a
// page without a connection shows nothing, never a guess); until the run it came from is read, the steps it edited name
// it ("Fork: edited at Research"). ForkName hands the same name to the whole row, so its title says it too.

import type { ReactElement } from "react";
import type { StudioRunView } from "@omega/studio-protocol/client";
import { useLoad } from "../app/hooks.js";
import { useOptionalConnection } from "../connection/ConnectionProvider.js";
import { forkEdits, forkUnchanged } from "../fork/fork-edits.js";
import { runVersionName } from "../fork/fork-name.js";
import { useStepName } from "../fork/StepNames.js";

/** The edit a fork made, read from the fork's own record. */
export function ForkEdit({ runId, parentNumber }: { readonly runId: string; readonly parentNumber?: number | undefined }): ReactElement | null {
  return <ForkName runId={runId} parentNumber={parentNumber}>{(name) => name === undefined ? null : <ForkEditWords name={name} />}</ForkName>;
}

/** The fork's name as its row shows it, under the row's button. */
export function ForkEditWords({ name }: { readonly name: string }): ReactElement {
  return <span className="thread-run-edited" data-testid="thread-run-edited">{name}</span>;
}

type Named = (name: string | undefined) => ReactElement | null;

/**
 * A fork's one name, read from its record and the run it came from, handed to `children`: undefined until both are read
 * (and on a page without a connection), so the row's words and its title say the same name. A parent that is not on the
 * fork's thread any more (`parentOnThread` false: a rollback deleted it) is not read, since the read would only answer
 * 404: the fork is named from its own record.
 */
export function ForkName({ runId, parentNumber, parentOnThread = true, children }: {
  readonly runId: string; readonly parentNumber?: number | undefined; readonly parentOnThread?: boolean; readonly children: Named;
}): ReactElement | null {
  const connected = useOptionalConnection() !== undefined;
  return connected ? <ForkNameRead runId={runId} parentNumber={parentNumber} parentOnThread={parentOnThread} named={children} /> : children(undefined);
}

function ForkNameRead({ runId, parentNumber, parentOnThread, named }: {
  readonly runId: string; readonly parentNumber: number | undefined; readonly parentOnThread: boolean; readonly named: Named;
}): ReactElement | null {
  const loaded = useLoad(`run-edits:${runId}`, (api) => api.getRun(runId));
  const stepName = useStepName();
  const lineage = loaded.state === "ready" && Object.hasOwn(loaded.value, "lineage") ? loaded.value.lineage : undefined;
  return lineage === undefined || lineage.relation !== "fork" || loaded.state !== "ready" ? named(undefined)
    : parentOnThread ? <ForkNameOf view={loaded.value} parentId={lineage.parentRunId} parentNumber={parentNumber} named={named} />
      : named(forkNameWith(loaded.value, undefined, parentNumber, stepName));
}

function ForkNameOf({ view, parentId, parentNumber, named }: {
  readonly view: StudioRunView; readonly parentId: string; readonly parentNumber: number | undefined; readonly named: Named;
}): ReactElement | null {
  const parent = useLoad(`run-edits:${parentId}`, (api) => api.getRun(parentId));
  const stepName = useStepName();
  if (parent.state === "loading") return named(undefined);
  return named(forkNameWith(view, parent.state === "ready" ? parent.value : undefined, parentNumber, stepName));
}

/** The fork's name from its record and, when read, the run it came from. */
function forkNameWith(view: StudioRunView, read: StudioRunView | undefined, parentNumber: number | undefined, stepName?: (id: string) => string): string | undefined {
  if (view.lineage === undefined) return undefined;
  return runVersionName({ relation: "fork", editedNodeIds: view.lineage.editedNodeIds, fromStep: view.lineage.parentStep,
    edits: forkEdits(view, read), unchanged: forkUnchanged(view, read), parentNumber, stepName });
}
