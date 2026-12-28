// The runs already reviewed in one queue: each with its verdict and note, and a button that reopens the run.
import { useEffect, useState, type ReactElement } from "react";
import type { StudioRunFeedback, StudioRunListItem } from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";
import { openStudioDrawer } from "../interrupts/drawer-events.js";
import { callerActorWords } from "../interrupts/decision-words.js";
import { ago, criterionTitle, judgementWords, THUMBS_KEY } from "./queue-scales.js";
import { runFallbackTitle, useRunRowTitles } from "../runs/run-title.js";
import { mapAtMost, READS_AT_ONCE } from "../connection/reads-at-once.js";
import { own } from "../util/shared-guards.js";
import { correctionOf, correctionText } from "../evaluators/RightAnswer.js";

export type ReviewedRow = Row;
type Row = { readonly runId: string; readonly threadId: string | null; /** Who reviewed it in this queue, and when. */ readonly reviewer?: string | undefined; readonly reviewedAt?: string | undefined; readonly failed: boolean; readonly feedback: readonly StudioRunFeedback[] };


/** `onReopen` shows the run in the reviewer to correct its review; without it Reopen opens the run's page. */
export function ReviewedList(props: { readonly queueId: string; readonly refresh: number; readonly onReopen?: (row: Row) => void }): ReactElement | null {
  const { queueId, refresh, onReopen } = props;
  const { connection } = useConnection();
  const [rows, setRows] = useState<readonly Row[]>([]);
  const [retry, setRetry] = useState(0);
  const [listFailed, setListFailed] = useState(false);
  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const page = await connection.call((api) => api.annotationQueues.listItems(queueId, { status: "done", limit: 20 }));
        const items = own(page, "items");
        const done = (Array.isArray(items) ? items as unknown[] : []).flatMap((item) => {
          const runId = own(item, "runId"), reviewer = own(item, "reviewer"), reviewedAt = own(item, "reviewedAt");
          return typeof runId === "string" ? [{ runId, reviewer: typeof reviewer === "string" ? reviewer : undefined, reviewedAt: typeof reviewedAt === "string" ? reviewedAt : undefined }] : [];
        });
        // Each run is read as the run titles are: at most four at once.
        const read = await mapAtMost(done, READS_AT_ONCE, async ({ runId, reviewer, reviewedAt }): Promise<Row> => {
          const threadId = await connection.call((api) => api.getRun(runId)).then((view) => {
            const found = own(view, "threadId");
            return typeof found === "string" ? found : null;
          }, () => null);
          try {
            const result = await connection.call((api) => api.listRunFeedback(runId));
            const list = own(result, "feedback");
            return { runId, threadId, reviewer, reviewedAt, failed: false, feedback: (Array.isArray(list) ? list as StudioRunFeedback[] : []).filter((entry) => own(entry, "source") === "studio") };
          } catch { return { runId, threadId, reviewer, reviewedAt, failed: true, feedback: [] }; }
        });
        if (live) { setRows(read); setListFailed(false); }
      } catch {
        // A failed read does not keep the rows of the read before it.
        if (live) { setRows([]); setListFailed(true); }
      }
    })();
    return () => { live = false; };
  }, [connection, queueId, refresh, retry]);
  const titles = useRunRowTitles(rows.map((row) => ({ id: row.runId, threadId: row.threadId }) as StudioRunListItem));
  if (listFailed) {
    return (
      <p className="reviewer-muted" data-testid="reviewer-reviewed-list-failed">Could not read the reviewed runs. <button type="button" className="link-button" onClick={() => setRetry((n) => n + 1)} data-testid="reviewer-reviewed-list-retry">Try again</button></p>
    );
  }
  if (rows.length === 0) return null;
  return (
    <section className="reviewer-reviewed" aria-label={`Reviewed runs (${rows.length})`} data-testid="reviewer-reviewed-list">
      <h4>Reviewed runs</h4>
      <ul>
        {rows.map((row) => {
          const verdicts = row.feedback;
          const title = titles.get(row.runId) ?? runFallbackTitle(row.runId);
          return (
            <li key={row.runId}>
              <div className="reviewer-reviewed-text">
                <strong>{title}</strong>
                {row.reviewer !== undefined && <span className="reviewer-muted" data-testid="reviewer-reviewed-by">By {callerActorWords(row.reviewer, connection.info?.caller)}{row.reviewedAt !== undefined && ` · ${ago(row.reviewedAt, Date.now())}`}</span>}
                {row.failed ? <span className="reviewer-muted" data-testid="reviewer-reviewed-failed">Could not read this review. <button type="button" className="link-button" onClick={() => setRetry((n) => n + 1)} data-testid="reviewer-reviewed-retry">Try again</button></span> : verdicts.map((entry, index) => {
                  const key = String(own(entry, "key") ?? ""), comment = own(entry, "comment");
                  const words = judgementWords(own(entry, "value"), own(entry, "score"));
                  return (
                    <span key={index}>
                      {key === THUMBS_KEY && words !== undefined ? words : <>{key === "team_note" ? "Note" : criterionTitle(key)}{words !== undefined ? `: ${words}` : ""}</>}
                      {typeof comment === "string" && comment !== "" ? ` ${comment}` : ""}
                      {correctionOf(entry) !== undefined ? ` Right answer: ${correctionText(correctionOf(entry)!)}` : ""}
                    </span>
                  );
                })}
              </div>
              <button type="button" className="button" data-variant="secondary" onClick={() => { if (onReopen !== undefined) onReopen(row); else openStudioDrawer("audit", undefined, row.runId, row.threadId); }} aria-label={`Reopen ${title}`} data-testid="reviewer-reopen">Reopen</button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
