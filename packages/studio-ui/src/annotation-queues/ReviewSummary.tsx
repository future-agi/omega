import { useEffect, useState, type ReactElement } from "react";
import type { StudioRunFeedback } from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";
import { callerActorWords } from "../interrupts/decision-words.js";
import { openStudioDrawer } from "../interrupts/drawer-events.js";
import { ago, criterionTitle, judgementWords, THUMBS_KEY } from "./queue-scales.js";
import { onReviewSaved } from "./review-events.js";
import { ownOf } from "../util/shared-guards.js";
import { correctionOf, RightAnswer } from "../evaluators/RightAnswer.js";
import "./review-summary.css";

// What reviewers said about a run, next to its answer. It stays small: the Review pages load only when the button is used.

export function ReviewSummary(props: { readonly runId: string | undefined }): ReactElement | null {
  const runId = props.runId;
  const { connection, epoch, gate } = useConnection();
  const ready = gate?.kind === "ready";
  const [loaded, setLoaded] = useState<{ runId: string; items: readonly StudioRunFeedback[] }>();
  const [saved, setSaved] = useState(0);
  useEffect(() => onReviewSaved(() => setSaved((n) => n + 1)), []);
  useEffect(() => {
    if (runId === undefined || !ready) return;
    let live = true;
    // A read that cannot even start (no client) draws nothing, like one that fails.
    Promise.resolve().then(() => connection.call((api) => api.listRunFeedback(runId))).then(
      (result) => { if (live) setLoaded({ runId, items: [...(ownOf(result, "feedback") ?? [])] }); },
      () => { if (live) setLoaded({ runId, items: [] }); }
    );
    return () => { live = false; };
  }, [connection, runId, ready, epoch, saved]);
  if (runId === undefined || loaded?.runId !== runId) return null;
  const reviews = loaded.items.filter((item) => ownOf(item, "source") === "studio");
  if (reviews.length === 0) return null;
  const now = Date.now();
  return (
    <aside className="review-summary" aria-label="Review">
      <h3>Reviewed</h3>
      <ul>
        {reviews.map((item, index) => {
          const key = ownOf(item, "key") ?? "", comment = ownOf(item, "comment"), at = ownOf(item, "createdAt");
          const words = judgementWords(ownOf(item, "value"), ownOf(item, "score"));
          return (
            <li key={ownOf(item, "id") ?? index}>
              <p>{key === THUMBS_KEY && words !== undefined ? <strong>{words}</strong> : <><strong>{criterionTitle(key)}</strong>{words !== undefined && `: ${words}`}</>}</p>
              {typeof comment === "string" && comment !== "" && <p>{comment}</p>}
              {correctionOf(item) !== undefined && <RightAnswer correction={correctionOf(item)!} />}
              <p className="muted">
                By {callerActorWords(ownOf(item, "actor") ?? "someone", ready ? gate.info?.caller : null)}
                {typeof at === "string" && <> · <time dateTime={at}>{ago(at, now)}</time></>}
              </p>
            </li>
          );
        })}
      </ul>
      <button type="button" className="button" data-variant="secondary" data-testid="review-summary-open"
        onClick={() => openStudioDrawer("review")}>Open the review queues</button>
    </aside>
  );
}
