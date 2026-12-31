// The conversations list's feedback filter (has feedback key = value): with a key given, the rail lists the turns that
// carry that feedback, newest first, from the server's run list (`GET /studio/v1/runs`); picking one opens it in its
// conversation (or on its agent, for a turn without one). "This agent" keeps the page's agent's turns of each page.

import { useEffect, useMemo, useState, type ReactElement } from "react";
import { STUDIO_RUN_FEEDBACK_LIMITS, StudioClientError, type StudioRunListItem } from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";
import { isRefusalWords, serverRefusedWords } from "../connection/caller-may.js";
import { RefusedNote } from "../connection/RefusedNote.js";
import type { Navigate } from "../router/useRoute.js";
import { EmptyClears } from "./EmptyClears.js";
import { feedbackRunQuery, noMatchWords, type ThreadFilters } from "./thread-words.js";
import { ownOf } from "../util/shared-guards.js";

type Loaded = { readonly state: "loading" } | { readonly state: "failed"; readonly message: string } |
  { readonly state: "ready"; readonly runs: readonly StudioRunListItem[]; readonly total: number; readonly nextOffset: number | null };

export interface FeedbackRunsProps {
  readonly entryId: string;
  readonly filters: ThreadFilters;
  readonly change: (filters: ThreadFilters) => void;
  readonly go: Navigate;
}


export function FeedbackRuns({ entryId, filters, change, go }: FeedbackRunsProps): ReactElement {
  const { connection, epoch, gate } = useConnection();
  const ready = gate?.kind === "ready";
  const scope = JSON.stringify(feedbackRunQuery(filters) ?? null);
  const [paging, setPaging] = useState({ scope, offsets: [0] });
  const offsets = paging.scope === scope ? paging.offsets : [0];
  const offset = offsets[offsets.length - 1]!;
  const target = useMemo(() => ({}), [connection, epoch, ready, scope, offset]);
  const [result, setResult] = useState<{ target: object; loaded: Loaded }>();
  const loaded: Loaded = result?.target === target ? result.loaded : { state: "loading" };
  const request = JSON.stringify(feedbackRunQuery(filters, 100, offset) ?? null);
  useEffect(() => {
    const query = JSON.parse(request) as ReturnType<typeof feedbackRunQuery> | null;
    if (!ready || query === null || query === undefined) return;
    let live = true;
    const timer = setTimeout(() => {
      connection.call((api) => api.listRuns(query)).then(
        (page) => {
          if (!live) return;
          const next = ownOf(page, "nextOffset");
          setResult({ target, loaded: { state: "ready", runs: [...(ownOf(page, "runs") ?? [])], total: ownOf(page, "total") ?? 0,
            nextOffset: typeof next === "number" && Number.isSafeInteger(next) && next > offset ? next : null } });
        },
        (error: unknown) => { if (live) setResult({ target, loaded: { state: "failed", message: refusal(error) } }); }
      );
    }, 200);
    return () => { live = false; clearTimeout(timer); };
  }, [connection, ready, request, offset, target]);
  const shown = loaded.state === "ready"
    ? loaded.runs.filter((run) => filters.scope === "all" || ownOf(run, "entryId") === entryId) : [];
  const open = (run: StudioRunListItem) => {
    const threadId = ownOf(run, "threadId"), runId = ownOf(run, "id");
    if (typeof threadId === "string") go({ kind: "thread", threadId, runId, xray: 0 });
    else go({ kind: "entry", entryId: ownOf(run, "entryId") ?? entryId, runId, xray: 0 });
  };
  const canPrevious = offsets.length > 1, nextOffset = loaded.state === "ready" ? loaded.nextOffset : null;
  return (
    <>
      {loaded.state === "loading" && <p className="quiet rail-note">Loading turns with this feedback…</p>}
      {loaded.state === "failed" && (isRefusalWords(loaded.message)
        ? <p className="rail-note" role="alert"><RefusedNote reason={loaded.message} /></p>
        : <p className="problem rail-note" role="alert">{loaded.message}</p>)}
      {loaded.state === "ready" && shown.length === 0 && (
        <div className="quiet rail-note" data-testid="rail-empty" data-filtered="true">
          <p>{loaded.total > 0 ? "No turns of this agent on this page have this feedback." : "No turns have this feedback."}</p>
          <p>{noMatchWords(filters)}</p>
          <EmptyClears filters={filters} change={change} />
        </div>
      )}
      {shown.length > 0 && (
        <ul className="thread-list" data-testid="feedback-runs" data-total={loaded.state === "ready" ? loaded.total : 0}>
          {shown.map((run, index) => (
            <li key={ownOf(run, "id") ?? index}>
              <button type="button" className="link-button" onClick={() => open(run)} data-testid="feedback-run">
                Turn {ownOf(run, "id")} · {statusWord(ownOf(run, "status"))}
              </button>
              <span className="quiet"> · <time dateTime={ownOf(run, "createdAt")}>{ownOf(run, "createdAt")}</time>
                {ownOf(run, "threadId") === null ? " · without a chat" : ""}</span>
            </li>
          ))}
        </ul>
      )}
      {loaded.state === "ready" && (
        <p className="quiet rail-note" role="status" data-testid="feedback-runs-count">
          {shown.length} shown on this page · {loaded.total} turns with this feedback on the server.
        </p>
      )}
      {(canPrevious || nextOffset !== null) && (
        <nav className="rail-note" aria-label="Turn pages">
          {canPrevious && <button type="button" className="link-button" onClick={() => setPaging({ scope, offsets: offsets.slice(0, -1) })}
            data-testid="feedback-previous-page">Previous</button>}
          {canPrevious && nextOffset !== null && " · "}
          {nextOffset !== null && <button type="button" className="link-button" onClick={() => setPaging({ scope, offsets: [...offsets, nextOffset] })}
            data-testid="feedback-next-page">Next</button>}
        </nav>
      )}
    </>
  );
}

function statusWord(status: string | undefined): string {
  return status === undefined || status === "" ? "Status unavailable" : status.charAt(0).toUpperCase() + status.slice(1);
}

/** A refused filter in words: the server names the field it refused. */
function refusal(error: unknown): string {
  // A 403 is the server's refusal of this read, in the one refusal look (caller-may.ts), never a failure.
  const refused = serverRefusedWords(error);
  if (refused !== undefined) return refused;
  if (error instanceof StudioClientError && error.status === 400) {
    const field = error.details !== undefined && Object.hasOwn(error.details, "field") ? error.details.field : undefined;
    if (field === "feedbackKey") {
      return `A feedback key starts with a letter or digit and holds only letters, digits and . _ : - (at most ${STUDIO_RUN_FEEDBACK_LIMITS.key}).`;
    }
    if (field === "feedbackValue") return `A feedback value is at most ${STUDIO_RUN_FEEDBACK_LIMITS.value} characters, with a key.`;
  }
  return `Something went wrong: ${error instanceof Error ? error.message : String(error)}`;
}
