// Which screen a route shows: one concern. The entries home; an entry's graph; or a thread's, which first
// reads the thread to learn its entry (again when the page's key is accepted again, or when `version`
// moves after the thread changed). A thread that is gone, or not bound to an entry yet, says so: one the project
// change stream says was deleted (here or elsewhere: the API, another tab, a script) at once, so no view goes on
// showing the thread or a run of it as if it were still there. It says "with its runs" only when they went too: a
// workflow module with its own run store keeps them. A thread this page is deleting itself (the rail's Delete…, once
// the server agreed) shows its entry instead, which is where the page goes next, so "deleted" never flashes.

import { useEffect, useState } from "react";
import type { StudioThread } from "@omega/studio-protocol/client";
import { useProject } from "../changes/ProjectProvider.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { createdThread } from "../threads/created-threads.js";
import type { GraphRoute, RunsRoute, StudioPageRoute } from "./routes.js";

export type Screen =
  | { readonly kind: "home" }
  | { readonly kind: "projects" }
  | { readonly kind: "project"; readonly projectId: string }
  | RunsRoute
  | { readonly kind: "graph"; readonly route: GraphRoute; readonly entryId: string; readonly thread: StudioThread | undefined }
  | { readonly kind: "loading" }
  | { readonly kind: "missing"; readonly message: string; readonly deleted?: boolean; readonly entryId?: string };

export type ThreadRead = { readonly id: string; readonly thread?: StudioThread; readonly message?: string };

/** What the page knows of deleted threads: which, the runs each one's deletion kept, and which this page is deleting. */
export interface DeletedThreads {
  readonly removed: ReadonlySet<string>;
  readonly kept: ReadonlyMap<string, readonly string[]>;
  readonly leaving: ReadonlySet<string>;
}

export const THREAD_DELETED = "This thread was deleted, with its runs.";
export const THREAD_DELETED_RUNS_KEPT =
  "This thread was deleted. Its runs were kept: they are in the workflow's own run store, which Studio does not delete from.";

export function useScreen(route: StudioPageRoute, version: number): Screen {
  const { connection, epoch, gate } = useConnection();
  const { removedThreads, keptRuns, leaving, setLeaving } = useProject();
  const threadId = route.kind === "thread" ? route.threadId : undefined;
  const [read, setRead] = useState<ThreadRead | undefined>();
  const ready = gate.kind === "ready";
  useEffect(() => {
    if (threadId === undefined || !ready) return;
    let live = true;
    connection.call((api) => api.getThread(threadId)).then(
      (thread) => { if (live) setRead({ id: threadId, thread }); },
      (error: unknown) => { if (live) setRead({ id: threadId, message: error instanceof Error ? error.message : String(error) }); }
    );
    return () => { live = false; };
  }, [connection, epoch, ready, threadId, version]);
  // Once the page has left a thread it deleted, it is no longer leaving it: back to its link says it was deleted.
  useEffect(() => { for (const id of leaving) if (id !== threadId) setLeaving(id, false); }, [leaving, setLeaving, threadId]);
  return screenOf(route, shownRead(threadId, read), { removed: removedThreads, kept: keptRuns, leaving });
}

/**
 * The read a thread's screen is judged from: the page's own read of the thread once it is in; until then, a thread this
 * page just created, as the server answered the create (threads/created-threads.ts), so it is shown at once and the
 * workspace is never mounted again for it (its first reply is followed from its start). Any other thread waits for its
 * read. Pure, given what the page created.
 */
export function shownRead(
  threadId: string | undefined, read: ThreadRead | undefined, created: (id: string) => StudioThread | undefined = createdThread
): ThreadRead | undefined {
  if (threadId === undefined || read?.id === threadId) return read;
  const seeded = created(threadId);
  return seeded === undefined ? read : { id: seeded.id, thread: seeded };
}

/** The screen for a route, given the page's last read of its thread and what it knows of deleted threads. Pure. */
export function screenOf(route: StudioPageRoute, read: ThreadRead | undefined, deleted: DeletedThreads): Screen {
  if (route.kind === "home") return { kind: "home" };
  if (route.kind === "projects") return { kind: "projects" };
  if (route.kind === "project") return { kind: "project", projectId: route.projectId };
  if (route.kind === "runs") return route;
  if (route.kind === "entry") return { kind: "graph", route, entryId: route.entryId, thread: undefined };
  if (deleted.removed.has(route.threadId)) {
    const entryId = read?.id === route.threadId ? read.thread?.entryId ?? undefined : undefined;
    if (deleted.leaving.has(route.threadId) && entryId !== undefined) {
      return { kind: "graph", route: { kind: "entry", entryId, runId: undefined, xray: 0 }, entryId, thread: undefined };
    }
    const kept = (deleted.kept.get(route.threadId) ?? []).length > 0;
    return { kind: "missing", deleted: true, message: kept ? THREAD_DELETED_RUNS_KEPT : THREAD_DELETED, ...(entryId === undefined ? {} : { entryId }) };
  }
  if (read === undefined || read.id !== route.threadId) return { kind: "loading" };
  if (read.thread === undefined) return { kind: "missing", message: `This chat could not be opened: ${read.message ?? "not found"}` };
  if (read.thread.entryId === null) return { kind: "missing", message: "This chat has no entry: no run has been started on it." };
  return { kind: "graph", route, entryId: read.thread.entryId, thread: read.thread };
}
