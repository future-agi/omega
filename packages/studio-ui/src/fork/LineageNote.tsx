// The run bar's quiet line for a run that came from another (UX spec §4.10): "Fork of Branch 1 at step 2 · edited Route"
// (the step by its label, as the fork's one name says it),
// "Replay of Branch 1 from step 3", or "Copied from another thread". The parent opens from the turn's menu or the comparison
// (named by its place on the thread, or "a stateless run"); a parent no longer on the thread is said to be gone.
// Nothing for a run started from its entry.

import { writeOrigin } from "../compare/write-link.js";
import { Suspense, useEffect, useId, useState, type ReactElement } from "react"; import { lazyPart } from "../app/lazy-part.js";
import type { RunModel } from "../run/run-model.js";
import { EditedFields } from "./EditedFields.js";
import { useStepName } from "./StepNames.js";
import { parentWords, type ParentRun } from "./lineage.js";
import { StateChanged } from "./StateChanged.js";
import { stateEditOf } from "./state-edit-record.js";
import { useParentRun } from "./useParentRun.js";

// The comparison is the same panel the history uses; its code loads when a comparison is first opened.
const RunCompare = lazyPart("The comparison", async () => (await import("../compare/RunCompare.js")).RunCompare);

export interface LineageNoteProps {
  readonly run: RunModel | undefined;
  readonly openRun: (runId: string) => void;
  readonly compared?: string | undefined;
  /** The branch of the turn this one came from (the switcher's "Branch 1"); its place on the thread when absent. */
  readonly parentNumber?: number | undefined;
  /** A fork whose edit changed nothing: said unchanged, not edited. */
  readonly unchanged?: boolean | undefined;
}

export function LineageNote({ run, openRun, compared, parentNumber, unchanged }: LineageNoteProps): ReactElement | null {
  const parent = useParentRun(run);
  const comparisonId = useId();
  // See what changed (a State changed line) opens the comparison too; the turn's ⋯ showing or hiding it takes over again.
  const [opened, setOpened] = useState<string>();
  useEffect(() => { setOpened(undefined); }, [compared]);
  const see = (runId: string | undefined) => { setOpened(runId); writeOrigin(runId); };
  const stepName = useStepName();
  const view = run?.view;
  const lineage = view?.lineage;
  if (view === undefined || lineage === undefined || parent === undefined) return null;
  const expanded = compared === view.id || opened === view.id;
  const step = lineage.parentStep;
  // Step 0 is the workflow input, before any step ran.
  const where = step === null ? "" : step < 1 ? " from the start" : lineage.relation === "fork" ? ` at step ${step}` : ` from step ${step}`;
  const word = lineage.relation === "fork" ? "Fork of" : "Replay of";
  // A state edit made in this tab (none said for a fork whose edit changed nothing): the fields it changed, before and after (fork/state-edit-record.ts).
  const edit = lineage.relation === "fork" && !unchanged ? stateEditOf(view.id) : undefined;
  // The comparison lives in the turn's menu: the note says where, without another control on the line. As RunCompare
  // decides: a copy compares even when its parent is off this thread; any other run only while its parent is here.
  const hint = lineage.relation === "copy" || parent.kind !== "gone" ? MENU_HINT : undefined;
  return (
    <div className="lineage-note" data-testid="lineage-note" data-relation={lineage.relation} data-parent-run-id={lineage.parentRunId}
      title={expanded ? undefined : hint} aria-describedby={hint === undefined ? undefined : `${comparisonId}-hint`}>
      {lineage.relation === "copy" ? "Copied from another thread" : <>{word}{" "}
      <ParentLink parent={parent} openRun={expanded ? openRun : undefined} name={parentNumber === undefined ? undefined : `Branch ${parentNumber}`} />
      {where}
      {unchanged ? " · unchanged" : lineage.editedNodeIds.length > 0 && (
        <> · edited {[...new Set(lineage.editedNodeIds.map(stepName))].join(", ")}</>
      )}
      {lineage.editedNodeIds.length === 0 && edit !== undefined && <> · edited state</>}
      {edit !== undefined && <EditedFields before={edit.before} after={edit.after} testId="lineage-edited" />}</>}
      {lineage.relation === "fork" && <StateChanged view={view} comparing={opened === view.id} controls={comparisonId}
        onCompare={compared === view.id ? undefined : () => see(opened === view.id ? undefined : view.id)} />}
      {hint !== undefined && <span id={`${comparisonId}-hint`} className="sr-only">{hint}</span>}
        <div id={comparisonId}>{expanded && <Suspense fallback={<p className="quiet" role="status">Reading the run it came from…</p>}><RunCompare key={JSON.stringify([view.id, parent.runId])} child={view} parent={parent} parentNumber={parentNumber} /></Suspense>}</div>
    </div>
  );
}

const MENU_HINT = "Open the turn's menu to see what changed from its parent";

/** The parent's name: a button that opens it, or plain words when it is no longer on the thread. */
export function ParentLink({ parent, openRun, testId = "lineage-parent", name }: {
  readonly parent: ParentRun;
  /** The words for the run when it is on the thread (parentWords when absent). */
  readonly name?: string | undefined;
  readonly openRun: ((runId: string) => void) | undefined;
  readonly testId?: string;
}): ReactElement {
  const words = parent.kind === "gone" || name === undefined ? parentWords(parent) : name;
  if (parent.kind === "gone" || openRun === undefined) return <>{words}</>;
  return (
    <button type="button" className="link-button" onClick={() => openRun(parent.runId)} data-testid={testId} data-parent-run-id={parent.runId}>
      {words}
    </button>
  );
}
