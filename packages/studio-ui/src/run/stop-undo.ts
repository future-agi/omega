// Stop and undo (a native LangGraph thread turn): the agent's own process can put the thread back to before a running
// turn (cancel with action "rollback"). One concern, pure: where the control can act, and the words for a refusal.
import { StudioClientError, type StudioClient, type StudioEntry, type StudioProjectState, type StudioRunView } from "@omega/studio-protocol/client";
import { own } from "../util/shared-guards.js";


/** A runnable native LangGraph bridge entry: its own process can put a thread back to before a running turn. */
export function takesStopAndUndo(entry: StudioEntry | undefined): boolean {
  return own(entry, "kind") === "bridge" && own(entry, "framework") === "langgraph" && own(entry, "state") === "native" && own(entry, "runnable") === true;
}

/** The run can be undone now: queued, or running on its first attempt (the server's assertBridgeRollbackable). */
export function runUndoable(project: StudioProjectState, runId: string | undefined): boolean {
  if (runId === undefined || !Object.hasOwn(project.runs, runId)) return false;
  const run = project.runs[runId];
  const status = own(run, "status");
  return status === "queued" || (status === "running" && own(run, "attempt") === 1);
}

/** Plain words for a refused Stop and undo; any other failure, `bridge_rollback_not_executing` included, keeps the server's own message. */
export function stopUndoWords(error: unknown): string {
  const details = own(error, "details");
  if (own(details, "rolledBack") === "unknown") return "The turn stopped, but the agent didn't confirm the undo, so the turn is kept as stopped.";
  if (own(details, "rolledBack") === false) return "The turn stopped but couldn't be undone, so it is kept as stopped.";
  const status = own(details, "status");
  if (status === "succeeded" || status === "failed") return "This turn already ended, so there is nothing to undo.";
  return error instanceof Error ? error.message : String(error);
}

/** One undo at a time, and a late answer leaves the person where they are: navigation and the error show only while `stillHere`. */
export interface UndoTurn {
  readonly busy: { current: boolean };
  readonly cancel: () => Promise<unknown>;
  readonly stillHere: () => boolean;
  readonly leave: () => void;
  readonly fail: (message: string) => void;
}
export async function undoTurn(turn: UndoTurn): Promise<void> {
  if (turn.busy.current) return;
  turn.busy.current = true;
  try {
    await turn.cancel();
    if (turn.stillHere()) turn.leave();
  } catch (error) {
    if (turn.stillHere()) turn.fail(error instanceof Error ? error.message : String(error));
  } finally { turn.busy.current = false; }
}

/** Cancels with rollback; a refusal becomes an Error whose message is plain words (stopUndoWords). */
export async function cancelWithUndo(api: Pick<StudioClient, "cancel">, runId: string): Promise<StudioRunView> {
  try {
    return await api.cancel(runId, "rollback");
  } catch (error) {
    if (!(error instanceof StudioClientError)) throw error;
    throw new Error(stopUndoWords(error));
  }
}
