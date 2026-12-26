// Deletes the ticked runs of the runs list that have ended, after an inline confirmation. The server deletes one run at a time
// (DELETE /studio/v1/runs/{runId}); one it does not delete is said with its reason and does not keep the others.
import { useEffect, useRef, useState, type ReactElement } from "react";
import { StudioClientError, type StudioRunListItem } from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";
import { refusedOnAttempt } from "../connection/caller-may.js";
import { MemoryStays } from "../memory/MemoryStays.js";

const runs = (count: number): string => `${count} ${count === 1 ? "run" : "runs"}`;
const words = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export interface DeleteResult {
  readonly deleted: readonly string[];
  /** They were gone before, or are not this caller's: the server does not say which. */
  readonly missing: readonly string[];
  /** The runs the server keeps, each with what it said of it. */
  readonly kept: ReadonlyMap<string, string>;
  /** What ended the whole delete (no connection, a caller who may not delete runs), and the runs it had not come to. */
  readonly broken?: { readonly error: unknown; readonly left: readonly string[] };
}

/** Deletes these runs one after the other and says what came of each, also when it could not go on to the end. */
export async function deleteRuns(
  remove: (runId: string) => Promise<unknown>,
  ids: readonly string[],
): Promise<DeleteResult> {
  const deleted: string[] = [];
  const missing: string[] = [];
  const kept = new Map<string, string>();
  for (const [at, id] of ids.entries()) {
    try {
      await remove(id);
      deleted.push(id);
    } catch (error) {
      if (error instanceof StudioClientError && error.status === 404) missing.push(id);
      else if (error instanceof StudioClientError && error.status === 409)
        kept.set(id, words(error));
      else return { deleted, missing, kept, broken: { error, left: ids.slice(at) } };
    }
  }
  return { deleted, missing, kept };
}

/** `why`: the end of the whole delete in the page's words. */
export function deleteResultWords(
  { deleted, missing, kept, broken }: DeleteResult,
  why: (error: unknown) => string = words,
): string {
  const said = deleted.length > 0 ? [`Deleted ${runs(deleted.length)}.`] : [];
  if (missing.length > 0)
    said.push(
      `${runs(missing.length)} ${missing.length === 1 ? "was" : "were"} already gone, or not yours to delete.`,
    );
  if (kept.size > 0)
    said.push(`Couldn't delete ${runs(kept.size)}: ${[...new Set(kept.values())].join(" ")}`);
  if (broken !== undefined)
    said.push(
      `Couldn't delete ${said.length === 0 ? "the runs" : `the other ${runs(broken.left.length)}`}: ${why(broken.error)}`,
    );
  return said.join(" ");
}

export function DeleteRuns({
  ended,
  agentName,
  refused,
  done,
}: {
  /** The ticked runs that have ended; at least one. */
  readonly ended: readonly StudioRunListItem[];
  readonly agentName: (entryId: string) => string;
  /** Why this caller may not delete runs: the button is off and says so. */
  readonly refused: string | null;
  /**
   * What came of it, and the runs that are still there. Also called when this is no longer shown: the ticks, and with them
   * this question, go when the filter changes, and the runs are deleted all the same.
   */
  readonly done: (words: string, still: readonly string[]) => void;
}): ReactElement {
  const { connection } = useConnection();
  const [asking, setAsking] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const active = useRef(true);
  const busy = useRef<HTMLSpanElement>(null);
  const keep = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const asked = useRef(false);
  const count = ended.length;
  const chats = new Set(ended.map((run) => run.threadId ?? undefined));
  chats.delete(undefined);
  /** Of each agent one run of each chat, and its runs without a chat: its memory is read through them. */
  const agents = new Map<string, Map<string, string>>();
  for (const run of ended) {
    const entryId = run.entryId ?? run.workflowId;
    const ofChats = agents.get(entryId) ?? new Map<string, string>();
    agents.set(entryId, ofChats.set(run.threadId ?? run.id, run.id));
  }
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  // The question takes the focus of the button it replaces, and gives it back.
  useEffect(() => {
    if (asking) keep.current?.focus();
    else if (asked.current) opener.current?.focus();
    asked.current = asking;
  }, [asking]);
  // Both buttons go while it deletes: the word that says so has the focus until the list says what came of it.
  useEffect(() => {
    if (deleting) busy.current?.focus();
  }, [deleting]);
  const remove = async (): Promise<void> => {
    setDeleting(true);
    const ids = ended.map((run) => run.id);
    const result = await deleteRuns((id) => connection.call((api) => api.deleteRun(id)), ids);
    if (active.current) {
      setDeleting(false);
      setAsking(false);
    }
    done(
      deleteResultWords(
        result,
        (error) => refusedOnAttempt(error, "runs:delete", connection.info) ?? words(error),
      ),
      [...result.kept.keys(), ...(result.broken?.left ?? [])],
    );
  };
  if (!asking)
    return (
      <p className="runs-stop">
        <button
          ref={opener}
          type="button"
          className="button"
          data-variant="secondary"
          data-testid="runs-delete"
          disabled={refused !== null}
          title={refused ?? undefined}
          onClick={() => setAsking(true)}
        >
          Delete {runs(count)}
        </button>
      </p>
    );
  return (
    <div className="runs-toolbar" role="group" aria-label="Confirm delete">
      <p className="sheet-text">
        {`Delete ${runs(count)}? ${count === 1 ? "Its" : "Their"} stored data is deleted${
          chats.size === 0 ? "" : `; ${chats.size === 1 ? "the chat stays" : "the chats stay"}`
        }. This can't be undone.`}
      </p>
      {[...agents].map(([entryId, ofChats]) => (
        <MemoryStays
          key={entryId}
          runIds={[...ofChats.values()]}
          {...(agents.size > 1 ? { agent: agentName(entryId) } : {})}
        />
      ))}
      <div className="sheet-actions">
        {deleting ? (
          <span ref={busy} tabIndex={-1} className="muted" role="status">
            Deleting…
          </span>
        ) : (
          <>
            <button
              type="button"
              className="button"
              data-variant="danger"
              data-testid="runs-delete-confirm"
              onClick={() => {
                void remove();
              }}
            >
              Delete {runs(count)}
            </button>
            <button
              ref={keep}
              type="button"
              className="button"
              data-variant="secondary"
              data-testid="runs-delete-keep"
              onClick={() => setAsking(false)}
            >
              Keep {count === 1 ? "it" : "them"}
            </button>
          </>
        )}
      </div>
    </div>
  );
}
