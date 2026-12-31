// Deleting a thread asks first, by name (UX spec §4.9): the thread and its runs go, and that cannot be undone. A
// workflow module that brings its own run store keeps the runs (Studio cannot delete from it), and the dialog says
// so. While a run of the thread executes, the server refuses: the dialog says why and offers no Delete, in place,
// and the page stays on the thread. The dialog takes focus, gives it back when closed, and Esc keeps the thread.
// An Omega Agents thread (OWNER-09): the delete tombstones its harness session and deletes Studio's record. The dialog
// offers "Also erase the agent's saved transcript", checked by default; checked, the server also erases the harness
// transcript (and refuses, deleting nothing, if it cannot). Memory notes are never erased here: a memory scope is shared
// by every conversation that uses it, so the dialog names `omega agents purge --memory` for that and nothing here erases one.

import { useEffect, useRef, useState, type ReactElement } from "react";
import type { StudioThread, StudioThreadDeleteOptions } from "@omega/studio-protocol/client";
import type { Loaded } from "../app/hooks.js";
import { MemoryStays } from "../memory/MemoryStays.js";
import { threadName } from "./thread-words.js";
import { isRefusalWords, useCallerRefusal } from "../connection/caller-may.js";

/** What a refused delete of a thread with an executing run says (UX spec §5.2 `thread_busy`). */
export const THREAD_BUSY = "A run of this thread is executing. Wait for it to end or stop it, then delete the thread.";

/** The checkbox that also erases the agent's saved transcript. */
export const HARNESS_ERASE_LABEL = "Also erase the agent's saved transcript";
/** What an Omega Agents thread's delete does with the transcript when the box is checked. */
export const HARNESS_ERASED = "Deleting it stops this conversation from continuing in Studio and erases the agent's saved transcript under .omega/agents/sessions.";
/** What it does with the transcript when the box is not checked. */
export const HARNESS_KEPT = "Deleting it stops this conversation from continuing in Studio. The agent's saved transcript stays on disk under .omega/agents/sessions.";
/** What a delete never erases: memory notes, which every conversation of the scope shares. */
export const HARNESS_MEMORY_KEPT = "Notes the agent saved to memory under .omega/agents/memory stay; other conversations may share that memory scope. To erase a whole memory scope, for every conversation that uses it, run";
/** The explicit erase of one memory scope, which every session using it shares. */
export const HARNESS_PURGE_MEMORY = "omega agents purge --workspace <absolute-dir> --memory <scope>";

/** The thread the dialog names as the change stream tells it now (a run may end, or bind its entry, while it is open). */
export function deletingNow(threads: Readonly<Record<string, StudioThread>>, opened: StudioThread): StudioThread {
  return threads[opened.id] ?? opened;
}

/** Whether the thread's entry is known to be an Omega Agents entry; unknown (loading, failed, missing) is no. */
export function harnessSessionOf(entries: Loaded<readonly { readonly id: string; readonly kind: string }[]>, entryId: string | null): boolean {
  return entries.state === "ready" && entryId !== null && entries.value.find((entry) => entry.id === entryId)?.kind === "omega-agent";
}

export interface DeleteThreadProps {
  readonly thread: StudioThread;
  /** What the list calls it (thread-words.ts threadTitle); threadName when not given. */
  readonly name?: string | undefined;
  readonly problem: string | undefined;
  /** A run of the thread executes now: deleting is refused, so no Delete is offered. */
  readonly executing: boolean;
  /** The workflow's own run store keeps the runs. */
  readonly keepsRuns: boolean;
  /** The thread's entry is an Omega Agents entry: its harness keeps the transcript and memory on disk. */
  readonly harnessSession: boolean;
  readonly confirm: (request: StudioThreadDeleteOptions) => void;
  readonly keep: () => void;
}

/** What Delete asks of the server: the transcript's erase only for an Omega Agents thread whose box is checked. */
export function deleteThreadRequest(harness: boolean, erase: boolean): StudioThreadDeleteOptions {
  return harness && erase ? { eraseTranscript: true } : {};
}

/** What the dialog says will happen to the thread's runs. */
export function deleteThreadRunsLine(runCount: number, keepsRuns: boolean): string {
  if (runCount === 0) return "It has no runs.";
  const runs = runCount === 1 ? "Its run" : `Its ${runCount} runs`;
  if (keepsRuns) return `${runs} ${runCount === 1 ? "stays" : "stay"} in the workflow's own run store, which Studio does not delete from.`;
  return `${runs} ${runCount === 1 ? "is" : "are"} deleted with it.`;
}

export function DeleteThread({ thread, name: given, problem, executing, keepsRuns, harnessSession, confirm, keep }: DeleteThreadProps): ReactElement {
  const keepButton = useRef<HTMLButtonElement>(null);
  const [erase, setErase] = useState(true);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    keepButton.current?.focus();
    return () => previous?.focus();
  }, []);
  const name = given ?? threadName(thread);
  // A thread that never ran has no harness session to keep.
  const harness = harnessSession && thread.runCount > 0;
  // A refusal for the caller's role is said as the one reason, before the attempt (the server's list) or after it (a 403).
  const refused = useCallerRefusal("threads:delete");
  const shownProblem = executing || problem === THREAD_BUSY ? THREAD_BUSY : refused ?? (problem === undefined ? undefined : isRefusalWords(problem) ? problem : `Something went wrong: ${problem}`);
  return (
    <div className="sheet-backdrop" onClick={keep} onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); keep(); } }}>
      <div className="sheet" role="alertdialog" aria-modal="true" aria-labelledby="delete-thread-title"
        aria-describedby={harness ? "delete-thread-text delete-thread-harness" : "delete-thread-text"}
        onClick={(event) => event.stopPropagation()} data-testid="delete-thread" data-executing={executing}>
        <h2 id="delete-thread-title" className="sheet-title">Delete “{name}”?</h2>
        <p id="delete-thread-text" className="sheet-text" data-testid="delete-thread-runs">
          {deleteThreadRunsLine(thread.runCount, keepsRuns)} This can't be undone.
        </p>
        {harness && (
          <p id="delete-thread-harness" className="sheet-text" data-testid="delete-thread-harness">
            {erase ? HARNESS_ERASED : HARNESS_KEPT} {HARNESS_MEMORY_KEPT} <code>{HARNESS_PURGE_MEMORY}</code>.
          </p>
        )}
        {!harness && thread.lastRunId !== null && <MemoryStays runIds={[thread.lastRunId]} />}
        {harness && !executing && (
          <label className="sheet-check">
            <input type="checkbox" checked={erase} onChange={(event) => setErase(event.target.checked)} data-testid="delete-thread-erase" /> {HARNESS_ERASE_LABEL}
          </label>
        )}
        {shownProblem !== undefined && <p className="form-problem" role="alert" data-testid="delete-thread-problem">{shownProblem}</p>}
        <div className="sheet-actions">
          {!executing && <button type="button" className="button" data-variant="danger" onClick={() => confirm(deleteThreadRequest(harness, erase))} data-testid="confirm-delete"
            disabled={refused !== null} title={refused ?? undefined}>Delete {name}</button>}
          <button ref={keepButton} type="button" className="button" data-variant="secondary" onClick={keep} data-testid="keep-thread">Keep it</button>
        </div>
      </div>
    </div>
  );
}
