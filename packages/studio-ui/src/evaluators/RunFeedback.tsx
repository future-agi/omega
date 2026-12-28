import { useEffect, useState, type ReactElement } from "react";
import { STUDIO_RUN_FEEDBACK_LIMITS, StudioClientError, type StudioRunFeedback, type StudioRunFeedbackRequest } from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";
import { ago, criterionTitle, judgementWords, parseCriterion, THUMBS_KEY } from "../annotation-queues/queue-scales.js";
import { announceReviewSaved } from "../annotation-queues/review-events.js";
import { callerActorWords } from "../interrupts/decision-words.js";
import { refusedOnAttempt, refusedReason } from "../connection/caller-may.js";
import { RefusedNote } from "../connection/RefusedNote.js";
import { ownOf } from "../util/shared-guards.js";
import { correctionOf, RightAnswer, RightAnswerField, typedCorrection, useRunAnswer } from "./RightAnswer.js";

// Human feedback on a run: thumbs up or down with an optional comment and the right answer, and the run's feedback, newest first.
// Only the person who left an item can remove it: the server marks the caller's own items `mine`; an item written from this page counts too.
// A person has one thumb on a run: a new one takes the place of the one they gave on the page before. What a script sent stays.
type History = { readonly state: "loading" } | { readonly state: "failed"; readonly message: string } |
  { readonly state: "ready"; readonly items: readonly StudioRunFeedback[] };

export { THUMBS_KEY };
const NOT_OWNED = "Only the person who left this feedback can remove it.";

export function RunFeedback(props: { readonly runId: string }): ReactElement | null {
  const runId = ownOf(props, "runId");
  const { connection, epoch, gate } = useConnection();
  const ready = gate?.kind === "ready";
  const [loaded, setLoaded] = useState<{ runId: string; connection: typeof connection; history: History }>();
  const [comment, setComment] = useState(""), [right, setRight] = useState("");
  // The form is one control ("Rate this run") until a person opens it; it stays mounted, so its text is kept.
  const [rating, setRating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  // A 403 still met on a write, in the role's words (caller-may.ts): said in the refused-note look, never as a failure.
  const [refusal, setRefusal] = useState<string | undefined>();
  // Rating is the server's "feedback:create": a caller whose list leaves it out finds Rate this run off, with the reason.
  const refused = refusedReason(connection.info, "feedback:create");
  const [written, setWritten] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    if (runId === undefined || !ready) return;
    let live = true;
    setLoaded({ runId, connection, history: { state: "loading" } });
    setProblem(undefined); setRefusal(undefined);
    connection.call((api) => api.listRunFeedback(runId)).then(
      (result) => { if (live) setLoaded({ runId, connection, history: { state: "ready", items: [...(ownOf(result, "feedback") ?? [])] } }); },
      (error: unknown) => { if (live) setLoaded({ runId, connection, history: { state: "failed", message: words(error) } }); }
    );
    return () => { live = false; };
  }, [connection, runId, ready, epoch]);
  // The run's own answer is read when it is needed: to write the right one from it, or to show the two beside each other.
  const items = loaded?.history.state === "ready" ? loaded.history.items : [];
  const answer = useRunAnswer(rating || items.some((item) => correctionOf(item) !== undefined) ? runId : undefined);
  if (runId === undefined) return null;
  // Fence the render as well as the completion: a new target cannot briefly show the old run's feedback.
  const current = loaded?.runId === runId && loaded.connection === connection ? loaded : undefined;
  const history: History = current?.history ?? { state: "loading" };
  const mine = (item: StudioRunFeedback) => ownOf(item, "mine") === true || written.has(ownOf(item, "id") ?? "");
  const before = (history.state === "ready" ? history.items : []).filter((item) =>
    ownOf(item, "key") === THUMBS_KEY && ownOf(item, "source") === "studio" && ownOf(item, "id") !== undefined && mine(item));
  const update = (change: (items: readonly StudioRunFeedback[]) => readonly StudioRunFeedback[]) => setLoaded((previous) =>
    previous === current && previous !== undefined && previous.history.state === "ready"
      ? { ...previous, history: { state: "ready", items: change(previous.history.items) } } : previous);
  const send = (up: boolean) => {
    if (refused !== null) return;
    const text = comment.trim(), { correction: typed, problem: tooLong } = typedCorrection(right);
    if (tooLong !== undefined) { setProblem(tooLong); return; }
    const correction = typed ?? before.map(correctionOf).find((one) => one !== undefined);
    const request: StudioRunFeedbackRequest = { key: THUMBS_KEY, value: up, score: up ? 1 : 0, ...(text === "" ? {} : { comment: text }), ...(correction === undefined ? {} : { correction }) };
    setSaving(true); setProblem(undefined); setRefusal(undefined);
    connection.call((api) => api.addRunFeedback(runId, request, { source: "studio" })).then(
      async (item) => {
        // The new one is saved first: whatever fails after it, the run is never left without the rating.
        const gone = new Set<string>();
        for (const { id } of before) {
          await connection.call((api) => api.deleteRunFeedback(runId, id)).then(() => { gone.add(id); },
            (error: unknown) => { if (error instanceof StudioClientError && error.status === 404) gone.add(id); });
        }
        setSaving(false); setComment(""); setRight("");
        setWritten((ids) => new Set([...ids, item.id]));
        update((items) => [item, ...items.filter((other) => !gone.has(ownOf(other, "id") ?? ""))]);
        if (gone.size < before.length) setProblem("your earlier rating could not be removed, so both count. Remove it below.");
        announceReviewSaved();
      },
      (error: unknown) => { setSaving(false); fail(error, words(error)); }
    );
  };
  const remove = (item: StudioRunFeedback) => {
    const id = ownOf(item, "id");
    if (id === undefined || refused !== null) return;
    setProblem(undefined); setRefusal(undefined);
    connection.call((api) => api.deleteRunFeedback(runId, id)).then(
      () => { update((items) => items.filter((other) => ownOf(other, "id") !== id)); announceReviewSaved(); },
      (error: unknown) => { if (error instanceof StudioClientError && error.code === "feedback_not_owned") setProblem(NOT_OWNED); else fail(error, words(error)); }
    );
  };
  const fail = (error: unknown, otherwise: string) => {
    const said = refusedOnAttempt(error, "feedback:create", connection.info);
    if (said === undefined) setProblem(otherwise); else setRefusal(said);
  };
  return (
    <section aria-label="Feedback">
      <h3>Feedback</h3>
      {ready && (
        <div className="run-feedback-rate">
          <div className="refused-control">
            <button type="button" className="link-button" aria-expanded={rating && refused === null} aria-controls="run-feedback-form"
              disabled={refused !== null} data-refused={refused === null ? undefined : true} title={refused ?? undefined}
              aria-describedby={refused === null ? undefined : "run-feedback-why"}
              onClick={() => { if (refused === null) setRating(!rating); }} data-testid="run-feedback-open">Rate this run</button>
            <RefusedNote reason={refused} id="run-feedback-why" className="refused-line" />
          </div>
          {refused === null && <div id="run-feedback-form" className="run-feedback-form" hidden={!rating}>
            {before.length > 0 && <p className="quiet" data-testid="run-feedback-replaces">
              You rated this run already: {judgementWords(ownOf(before[0]!, "value"), ownOf(before[0]!, "score")) ?? "a thumb"}. A new rating takes its place{before.some((item) => correctionOf(item) !== undefined) && "; the right answer you wrote stays"}.
            </p>}
            <label>
              <span>Comment (optional)</span>
              <textarea value={comment} maxLength={STUDIO_RUN_FEEDBACK_LIMITS.comment} rows={2}
                onChange={(event) => setComment(event.target.value)} data-testid="run-feedback-comment" />
            </label>
            <RightAnswerField value={right} onChange={setRight} answer={answer} testId="run-feedback-correction" />
            {saving ? <p role="status">Saving feedback…</p> : (
              <p>
                <button type="button" className="button" data-variant="secondary" onClick={() => send(true)} data-testid="run-feedback-up">Thumbs up</button>{" "}
                <button type="button" className="button" data-variant="secondary" onClick={() => send(false)} data-testid="run-feedback-down">Thumbs down</button>
              </p>
            )}
          </div>}
        </div>
      )}
      {refusal !== undefined && <p role="alert"><RefusedNote reason={refusal} /></p>}
      {problem !== undefined && <p className="problem" role="alert">Something went wrong: {problem}</p>}
      {history.state === "loading" && <p role="status">Loading feedback…</p>}
      {history.state === "failed" && <p className="problem" role="alert">Could not load feedback: {history.message}</p>}
      {history.state === "ready" && (history.items.length === 0 ? <p>No feedback on this run yet.</p> : (
        <ol className="receipts">
          {history.items.map((item, index) => (
            <li className="receipt" data-testid="run-feedback-item" key={ownOf(item, "id") ?? index}>
              <p>{label(item)}</p>
              {typeof ownOf(item, "comment") === "string" && <p>{ownOf(item, "comment")}</p>}
              {correctionOf(item) !== undefined && <RightAnswer correction={correctionOf(item)!} answer={answer} />}
              <p className="muted">
                By {callerActorWords(ownOf(item, "actor") ?? "someone", ready ? gate.info?.caller : null)} · <time dateTime={ownOf(item, "createdAt")} title={ownOf(item, "createdAt")}>{ago(ownOf(item, "createdAt") ?? "", Date.now())}</time>
                {mine(item) && <>{" · "}<button type="button" className="link-button" onClick={() => { if (refused === null) remove(item); }}
                  disabled={refused !== null} data-refused={refused === null ? undefined : true} title={refused ?? undefined}
                  aria-label={`Remove feedback ${ownOf(item, "key") ?? ""}`} data-testid="run-feedback-remove">Remove</button></>}
              </p>
            </li>
          ))}
        </ol>
      ))}
    </section>
  );
}

function words(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** One judgement in words: "Thumbs up", "Answer quality: Good (4 of 5)". The criterion's stored key stays in a tooltip. */
function label(item: StudioRunFeedback): ReactElement {
  const key = ownOf(item, "key") ?? "Feedback";
  const said = judgementWords(ownOf(item, "value"), ownOf(item, "score"));
  if (key === THUMBS_KEY && said !== undefined) return <strong>{said}</strong>;
  return <><strong title={key}>{criterionTitle(parseCriterion(key).name)}</strong>{said !== undefined && `: ${said}`}</>;
}
