// The queue reviewer: claim the next run of one queue, read it, leave feedback, save and move on.
import { useEffect, useRef, useState, type KeyboardEvent, type ReactElement } from "react";
import type { StudioAnnotationQueue, StudioAnnotationQueueClaim, StudioRunFeedback, StudioRunFeedbackRequest, StudioInfo, StudioRunListItem, StudioRunView } from "@omega/studio-protocol/client";
import { refusedOnAttempt, refusedReason } from "../connection/caller-may.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { RefusedNote } from "../connection/RefusedNote.js";
import { openRecordOver } from "../interrupts/drawer-events.js";
import "../presets/presets.css";
import { FIVE_STEP_LABELS, THUMBS_KEY, criterionTitle, parseCriterion, type Criterion } from "./queue-scales.js";
import { announceReviewSaved } from "./review-events.js";
import { queueErrorWords, reviewedWords, unfinishedWords } from "./queue-words.js";
import { relativeTime } from "./run-words.js";
import { runFallbackTitle, useRunRowTitles } from "../runs/run-title.js";
import { useEntryNames } from "../presets/run-assistants.js";
import { ReviewedList, type ReviewedRow } from "./ReviewedList.js";
import { AddRunsPicker } from "./AddRunsPicker.js";
import { own } from "../util/shared-guards.js";
import { correctionOf, correctionText, RightAnswerField, typedCorrection } from "../evaluators/RightAnswer.js";
import { EMPTY_READING, readInput, readOutput, type Reading } from "./run-reading.js";
import "./reviewer.css";

export interface QueueReviewerProps {
  readonly queue: StudioAnnotationQueue; readonly onBack: () => void; readonly readOnly?: boolean;
  /** Claims the first waiting run at once (opened from an "Added N to …" link). */
  readonly start?: boolean;
  /** Closes the sheet the reviewer sits in, as a link to another page is followed. */
  readonly onLeave?: () => void;
}

const EMPTY_THUMBS = "Choose a thumbs up or down, or add a note, before Done. Skip leaves the run waiting.";
const EMPTY_RATED = "Rate at least one thing, or add a note, before Done. Skip leaves the run waiting.";
const NOTE_KEY = "team_note";
const DEFAULT_CRITERION: Criterion = { name: THUMBS_KEY, scale: "thumbs" };

const ownText = (value: unknown, key: string): string | undefined => { const found = own(value, key); return typeof found === "string" ? found : undefined; };
const capital = (text: string) => text === "" ? "" : text.charAt(0).toUpperCase() + text.slice(1);
/** A failed claim or review: a refusal (403) in the one refusal wording (caller-may.ts), never the server's bare reason or the generic line. */
const failure = (error: unknown, info: StudioInfo | undefined) => refusedOnAttempt(error, "queues:review", info) ?? ownText(error, "message") ?? "Something went wrong. Please try again.";

type Skipped = { readonly itemId: string; readonly run: StudioRunListItem };
type Held = { readonly run: StudioRunListItem; readonly itemId: string; readonly runId: string; readonly threadId: string | null; readonly status: string; readonly entry: string;
  /** A run reopened from Reviewed runs: its saved review, which Done replaces through the run's feedback. */
  readonly reopened?: readonly StudioRunFeedback[] };
type Detail = { readonly itemId: string; readonly state: "loading" | "failed" | "ready"; /** The run's own status as it was just read; the claim's can be older. */ readonly status?: string; readonly input: Reading; readonly output: Reading; readonly steps: readonly { name: string; status: string }[] };

function heldOf(claim: StudioAnnotationQueueClaim): Held {
  const item = own(claim, "item"), run = own(claim, "run");
  return {
    run: run as StudioRunListItem,
    itemId: ownText(item, "id") ?? "", runId: ownText(item, "runId") ?? ownText(run, "id") ?? "",
    threadId: ownText(run, "threadId") ?? null, status: ownText(run, "status") ?? "",
    entry: ownText(run, "entryId") ?? ownText(run, "workflowId") ?? ""
  };
}
function detailOf(itemId: string, view: StudioRunView): Detail {
  const steps = own(view, "steps");
  const list = Array.isArray(steps) ? steps as unknown[] : [];
  const first = list.length > 0 ? list[0] : undefined;
  return {
    itemId, state: "ready", status: ownText(view, "status") ?? "", input: readInput(own(first, "input")), output: readOutput(own(view, "output")),
    steps: list.map((step) => ({ name: ownText(step, "nodeId") ?? "step", status: ownText(step, "status") ?? "" }))
  };
}

export function QueueReviewer(props: QueueReviewerProps): ReactElement {
  const { queue, onBack } = props;
  const readOnly = Object.hasOwn(props, "readOnly") && props.readOnly === true;
  const start = Object.hasOwn(props, "start") && props.start === true;
  const { connection } = useConnection();
  const entryNames = useEntryNames();
  const keys = Array.isArray(queue.feedbackKeys) && queue.feedbackKeys.length > 0 ? queue.feedbackKeys : null;
  const criteria: readonly Criterion[] = keys === null ? [DEFAULT_CRITERION] : keys.map(parseCriterion);
  const [held, setHeld] = useState<Held | undefined>();
  const [detail, setDetail] = useState<Detail | undefined>();
  const [claiming, setClaiming] = useState(false);
  const [empty, setEmpty] = useState(false);
  const [notice, setNotice] = useState<string | undefined>();
  const [problem, setProblem] = useState<string | undefined>();
  const [claimedByOther, setClaimedByOther] = useState(false);
  const [saving, setSaving] = useState(false);
  const [reviewed, setReviewed] = useState(0);
  const [skipped, setSkipped] = useState<readonly Skipped[]>([]);
  const [showSkipped, setShowSkipped] = useState(false);
  const [skippedProblem, setSkippedProblem] = useState<string | undefined>();
  const [note, setNote] = useState("");
  /** The right answer as it is typed, and as a reviewed run held it. */
  const [right, setRight] = useState<{ readonly text: string; readonly before?: ReturnType<typeof correctionOf> }>({ text: "" });
  const [saved, setSaved] = useState<string | undefined>();
  const [ratings, setRatings] = useState<Record<string, string>>({});
  const [comments, setComments] = useState<Record<string, string>>({});
  const [picking, setPicking] = useState(false);
  const [addedHere, setAddedHere] = useState(0);
  // The queue's counts as the server had them last, with what this page had reviewed and added by then: other people review it too.
  const [read, setRead] = useState<{ readonly counts: StudioAnnotationQueue["counts"]; readonly reviewed: number; readonly added: number }>({ counts: queue.counts, reviewed: 0, added: 0 });
  const mine = useRef({ reviewed: 0, added: 0 });
  const [corrected, setCorrected] = useState(0);
  // Each run's place in this pass, given the first time it is shown: a run reopened from Skipped keeps its number.
  const [numbers, setNumbers] = useState<ReadonlyMap<string, number>>(() => new Map());
  const wasPicking = useRef(false);
  const busy = useRef(false), active = useRef(true), latest = useRef<() => void>(() => undefined), runSection = useRef<HTMLElement>(null), problemRef = useRef<HTMLParagraphElement>(null);
  const emptyForm = keys === null ? EMPTY_THUMBS : EMPTY_RATED;
  // What the caller's list (info.caller.may) refuses is off where it shows, with the reason (caller-controls.ts).
  const reviewRefused = refusedReason(connection.info, "queues:review"), addRefused = refusedReason(connection.info, "queues:add");
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);

  // A claimed run takes the focus (the button that claimed it is gone), so 1, 2 and Ctrl+Enter work at once.
  const heldItem = held?.itemId;
  useEffect(() => { if (heldItem !== undefined) runSection.current?.focus({ preventScroll: true }); }, [heldItem]);

  // Opened from an "Added N to …" link: the first waiting run, without the extra Review next run step.
  useEffect(() => { if (start && !readOnly && reviewRefused === null) void claimNext(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // The Skipped list sits below the run and its form: opening it brings it into view.
  // The picker takes focus as it opens (AddRunsPicker); as it closes, focus goes back to a button that adds runs.
  useEffect(() => {
    if (wasPicking.current && !picking && typeof document !== "undefined") {
      (document.querySelector<HTMLElement>('[data-testid="reviewer-add-runs"]') ?? document.querySelector<HTMLElement>('[data-testid="reviewer-add-runs-open"]'))?.focus?.({ preventScroll: true });
    }
    wasPicking.current = picking;
  }, [picking]);

  useEffect(() => { if (showSkipped && typeof document !== "undefined") document.querySelector('[data-testid="reviewer-skipped-list"]')?.scrollIntoView?.({ block: "nearest" }); }, [showSkipped]);

  const resetForm = () => { setNote(""); setRight({ text: "" }); setRatings({}); setComments({}); setClaimedByOther(false); };
  const titles = useRunRowTitles(held === undefined ? skipped.map((entry) => entry.run) : [...skipped.map((entry) => entry.run), { id: held.runId, threadId: held.threadId } as StudioRunListItem]);
  const rate = (name: string, value: string) => { setProblem((now) => now === emptyForm ? undefined : now); setRatings((now) => ({ ...now, [name]: value })); };

  // Claims the next run. `keepNotice` carries a sentence about the run just left.
  // `add` is a run being skipped now; `item` asks for one particular skipped run. Returns true when the claim worked.
  const claimNext = async (message?: string, options: { readonly add?: Skipped; readonly item?: string } = {}): Promise<boolean> => {
    const passOver = [...skipped.map((entry) => entry.itemId), ...(options.add === undefined ? [] : [options.add.itemId])];
    setClaiming(true); setProblem(undefined); setSkippedProblem(undefined); setNotice(message); setEmpty(false);
    try {
      const claim = await connection.call((api) => options.item !== undefined ? api.annotationQueues.claim(queue.id, { item: options.item }) : passOver.length > 0 ? api.annotationQueues.claim(queue.id, { skip: passOver }) : api.annotationQueues.claim(queue.id));
      if (!active.current) return false;
      const add = options.add;
      if (add !== undefined) setSkipped((now) => [...now, add]);
      if (options.item !== undefined) { const taken = options.item; setSkipped((now) => now.filter((entry) => entry.itemId !== taken)); setShowSkipped(false); }
      resetForm();
      readCounts();
      if (claim === null || claim === undefined) {
        setHeld(undefined); setDetail(undefined); setEmpty(true);
        // "Saved. Next run:" would promise a run that is not there.
        setNotice(message === undefined ? undefined : message.replace(/ Next run:$/, ""));
        return true;
      }
      const next = heldOf(claim);
      setNumbers((now) => now.has(next.itemId) ? now : new Map(now).set(next.itemId, now.size + 1));
      show(next);
      return true;
    } catch (error) {
      if (active.current) {
        if (options.item !== undefined) {
          const wanted = options.item;
          setSkippedProblem(queueErrorWords(error, "queues:review", connection.info));
          if (ownText(error, "code") === "item_not_found") setSkipped((now) => now.filter((entry) => entry.itemId !== wanted));
        } else setProblem(failure(error, connection.info));
      }
      return false;
    } finally { if (active.current) setClaiming(false); }
  };
  // The counts are read again with every run that is taken; a read that fails keeps the last ones.
  const readCounts = () => {
    const then = { ...mine.current };
    connection.call((api) => api.annotationQueues.get(queue.id)).then((now) => { if (active.current) setRead({ counts: now.counts, ...then }); }, () => undefined);
  };
  const show = (next: Held) => {
    setHeld(next); setDetail({ itemId: next.itemId, state: "loading", input: EMPTY_READING, output: EMPTY_READING, steps: [] });
    connection.call((api) => api.getRun(next.runId)).then(
      (view) => {
        if (!active.current) return;
        setDetail((now) => now !== undefined && now.itemId === next.itemId ? detailOf(next.itemId, view) : now);
        if (next.reopened !== undefined) setHeld((now) => now?.itemId === next.itemId ? { ...now, status: ownText(view, "status") ?? "", entry: ownText(view, "entryId") ?? ownText(view, "workflowId") ?? "" } : now);
      },
      () => { if (active.current) setDetail((now) => now !== undefined && now.itemId === next.itemId ? { ...now, state: "failed" } : now); }
    );
  };
  // Reopen shows a reviewed run here with its saved review filled in; a run being reviewed waits under Skipped.
  const reopen = (row: ReviewedRow) => {
    if (claiming || saving) return;
    if (held !== undefined && held.reopened === undefined) { const left = held; setSkipped((now) => [...now, { itemId: left.itemId, run: left.run }]); }
    resetForm(); setProblem(undefined); setNotice(undefined);
    const filled: Record<string, string> = {}, said: Record<string, string> = {};
    let kept = "";
    // Only the reviewer's own entries for this queue's keys and the note: others' feedback and the run page's stay as they are.
    const names = new Set<string>([...criteria.map((item) => item.name), NOTE_KEY]);
    const ownHere = row.feedback.filter((entry) => own(entry, "mine") === true && names.has(ownText(entry, "key") ?? ""));
    // The newest entry per key fills the form.
    const newest = new Map<string, StudioRunFeedback>();
    for (const entry of ownHere) {
      const key = ownText(entry, "key") ?? "", seen = newest.get(key);
      if (seen === undefined || (ownText(entry, "createdAt") ?? "") > (ownText(seen, "createdAt") ?? "")) newest.set(key, entry);
    }
    for (const entry of newest.values()) {
      const key = ownText(entry, "key") ?? "", comment = ownText(entry, "comment") ?? "";
      if (key === NOTE_KEY) { if (comment !== "") kept = comment; continue; }
      const criterion = criteria.find((item) => item.name === key);
      if (criterion === undefined) continue;
      const value = own(entry, "value"), score = own(entry, "score");
      if (criterion.scale === "thumbs") {
        if (value === true || value === "up" || score === true || score === 1) filled[key] = "up";
        else if (value === false || value === "down" || score === false || score === 0) filled[key] = "down";
      } else if (typeof score === "number" && score >= 1 && score <= 5) filled[key] = String(score);
      if (comment !== "") { if (keys === null) kept = kept === "" ? comment : kept; else said[key] = comment; }
    }
    // A right answer the review holds is filled in too, so that saving it again does not lose it.
    const before = [...ownHere].sort((a, b) => (ownText(b, "createdAt") ?? "").localeCompare(ownText(a, "createdAt") ?? "")).map(correctionOf).find((found) => found !== undefined);
    setRatings(filled); setComments(said); setNote(kept); setRight(before === undefined ? { text: "" } : { text: correctionText(before), before });
    show({ run: { id: row.runId, threadId: row.threadId } as StudioRunListItem, itemId: `reopened:${row.runId}`, runId: row.runId, threadId: row.threadId, status: "", entry: "", reopened: ownHere });
  };
  const closeReopened = () => { if (saving) return; setHeld(undefined); setDetail(undefined); resetForm(); setProblem(undefined); };
  const skipThis = () => {
    if (held?.reopened !== undefined) { closeReopened(); return; }
    if (held === undefined || claiming || saving) return;
    void claimNext(undefined, { add: { itemId: held.itemId, run: held.run } });
  };
  const reviewSkipped = (itemId: string) => { if (!claiming && !saving) void claimNext(undefined, { item: itemId }); };

  const shown = held !== undefined && detail !== undefined && detail.itemId === held.itemId ? detail : undefined;
  // A run can be in a queue before it has ended: what its last step gave is not its answer, and a rating would stay with the real one.
  const unfinished = shown?.state === "ready" ? unfinishedWords(shown.status ?? "") : undefined;
  const done = async () => {
    if (held === undefined || busy.current || claiming || unfinished !== undefined) return;
    const feedback: StudioRunFeedbackRequest[] = [];
    for (const criterion of criteria) {
      const rating = Object.hasOwn(ratings, criterion.name) ? ratings[criterion.name]! : "";
      // With the default verdict the one note box is the verdict's comment.
      const said = keys === null ? (rating === "" ? "" : note.trim()) : Object.hasOwn(comments, criterion.name) ? comments[criterion.name]!.trim() : "";
      if (rating === "" && said === "") continue;
      const step = criterion.scale === "1-5" ? Number(rating) : 0;
      const scored = rating === "" ? {}
        : criterion.scale === "thumbs" ? { value: rating === "up", score: rating === "up" ? 1 : 0 }
        : { value: FIVE_STEP_LABELS[step - 1] ?? rating, score: step };
      feedback.push({ key: criterion.name, ...scored, ...(said === "" ? {} : { comment: said }) });
    }
    const extra = note.trim();
    const carried = feedback.length > 0 && keys === null;
    // The note also goes on the run as feedback, so it stays with the run when the queue is deleted.
    if (extra !== "" && !carried) feedback.push({ key: NOTE_KEY, comment: extra });
    // The right answer goes with the first thing that is said, or alone under the note's key.
    const { correction, problem: tooLong } = typedCorrection(right.text, right.before);
    if (tooLong !== undefined) { setProblem(tooLong); return; }
    if (correction !== undefined) feedback[0] = { ...(feedback[0] ?? { key: NOTE_KEY }), correction };
    // Done with nothing entered asks for a verdict beside the button; nothing is sent and the run stays pending.
    if (feedback.length === 0) {
      setProblem(emptyForm);
      if (typeof document !== "undefined") {
        const first = document.querySelector<HTMLElement>('[data-testid="reviewer-up"], [data-testid="reviewer-key-up"], [data-testid="reviewer-step"]');
        (first ?? problemRef.current)?.focus?.({ preventScroll: true });
        // The alert is in the pinned Done/Skip row, so it is on screen; the thing to rate is brought into view above that row.
        (first ?? problemRef.current)?.scrollIntoView?.({ block: "nearest" });
      }
      return;
    }
    busy.current = true; setSaving(true); setProblem(undefined); setClaimedByOther(false);
    if (held.reopened !== undefined) {
      // A reviewed run: the new review is added to the run, then the saved one it replaces is removed.
      const { runId, reopened } = held;
      try {
        for (const entry of feedback) await connection.call((api) => api.addRunFeedback(runId, entry, { source: "studio" }));
        for (const entry of reopened) await connection.call((api) => api.deleteRunFeedback(runId, entry.id)).catch(() => undefined);
      } catch (error) {
        busy.current = false;
        if (active.current) { setSaving(false); setProblem(failure(error, connection.info)); }
        return;
      }
      busy.current = false;
      if (!active.current) return;
      setSaving(false); setHeld(undefined); setDetail(undefined); resetForm(); setCorrected((n) => n + 1);
      setNotice("Saved the changed review."); announceReviewSaved();
      return;
    }
    try {
      await connection.call((api) => api.annotationQueues.review(queue.id, held.itemId, { feedback, ...(extra === "" ? {} : { note: extra }) }, { source: "studio" }));
    } catch (error) {
      busy.current = false;
      if (!active.current) return;
      setSaving(false);
      const code = ownText(error, "code");
      if (code === "item_claimed") { setClaimedByOther(true); setProblem("Another reviewer holds this run. It stays in the queue; try the next one."); return; }
      if (code === "item_reviewed") { await claimNext("Someone already reviewed this run."); return; }
      if (code === "item_not_found") { await claimNext("This run is not available to you any more."); return; }
      setProblem(failure(error, connection.info));
      return;
    }
    busy.current = false;
    if (!active.current) return;
    setSaving(false); setSaved(extra === "" ? undefined : extra); setReviewed((n) => n + 1); mine.current.reviewed++; announceReviewSaved();
    await claimNext("Saved. Next run:");
  };
  latest.current = () => { void done(); };
  const lookAgain = () => { if (held !== undefined && !claiming) show(held); };

  const onKeyDown = (event: KeyboardEvent) => {
    if (readOnly || held === undefined) return;
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); latest.current(); return; }
    const target = event.target as { tagName?: string; type?: string } | null;
    const tag = String(target?.tagName ?? "").toUpperCase();
    if (event.ctrlKey || event.metaKey || event.altKey || tag === "TEXTAREA" || tag === "SELECT" || (tag === "INPUT" && target?.type !== "radio")) return;
    const scaled = criteria.find((criterion) => criterion.scale === "1-5"), thumbed = criteria.find((criterion) => criterion.scale === "thumbs");
    const key = event.key.toLowerCase();
    if (key.length === 1 && key >= "1" && key <= "5" && scaled !== undefined) rate(scaled.name, key);
    else if (criteria.length === 1 && thumbed !== undefined && (key === "1" || key === "2")) rate(thumbed.name, key === "1" ? "up" : "down");
    else if (thumbed !== undefined && (key === "y" || key === "n")) rate(thumbed.name, key === "y" ? "up" : "down");
  };

  const counts = read.counts === null || read.counts === undefined ? null
    : { pending: Math.max(0, read.counts.pending + addedHere - read.added - (reviewed - read.reviewed)), done: read.counts.done + reviewed - read.reviewed };
  /** How many other people have reviewed since this queue was opened. */
  const byOthers = Math.max(0, (counts?.done ?? 0) - reviewed - (queue.counts?.done ?? 0));
  // Nothing waiting is known only when the counts are; hidden counts keep the button. No runs at all (or a claim that came back empty with none done) says what to do.
  const nothingWaiting = counts !== null && counts.pending === 0 && skipped.length === 0;
  const noRuns = counts !== null && counts.done === 0 && skipped.length === 0 && (counts.pending === 0 || empty);
  const instructions = typeof queue.instructions === "string" && queue.instructions !== "" ? queue.instructions : null;
  const lock = saving || claiming;
  const keyHints = [criteria.some((c) => c.scale === "1-5") ? "1-5 score" : "", criteria.some((c) => c.scale === "thumbs") ? "y/n thumbs" : "", "Ctrl+Enter done"].filter((part) => part !== "");
  const hint = `Keys: ${keyHints.join(", ")}`;
  // This pass: the runs reviewed in it and the ones still waiting (skipped and held runs wait too). The held run's number is the one it got
  // when first shown; the total grows to it if counts read earlier fall short, so no two runs share a number.
  // Numbered within the queue: the runs it had done when opened come first.
  const before = counts === null ? 0 : counts.done - reviewed;
  const position = held === undefined ? 0 : before + (numbers.get(held.itemId) ?? numbers.size + 1);
  const passTotal = counts === null ? null : Math.max(counts.done + counts.pending, position, 1);

  return (
    <div className="reviewer" data-testid="reviewer" onKeyDown={onKeyDown}>
      <div className="reviewer-head">
        <button type="button" className="link-button" onClick={onBack} data-testid="reviewer-back">Back to queues</button>
        <h3>{queue.name}</h3>
        {!readOnly ? <button type="button" className="button" data-variant="secondary" aria-expanded={picking} disabled={addRefused !== null} title={addRefused ?? undefined}
          onClick={() => setPicking((now) => !now)} data-testid="reviewer-add-runs-open">Add runs</button> : null}
        {!readOnly ? <RefusedNote reason={addRefused} /> : null}
      </div>
      {picking && !readOnly ? <AddRunsPicker queue={queue} onClose={() => setPicking(false)} {...(props.onLeave !== undefined ? { onLeave: props.onLeave } : {})}
        onAdded={(count) => { setAddedHere((now) => now + count); mine.current.added += count; setEmpty(false); }}
        onReviewFirst={() => { setPicking(false); if (held === undefined) void claimNext(); }} /> : null}
      {instructions !== null ? <p className="reviewer-instructions" data-testid="reviewer-instructions">{instructions}</p> : null}
      {counts !== null ? <p className="reviewer-counts" data-testid="reviewer-counts">{reviewedWords(counts)}, {counts.pending} waiting</p> : null}
      <p className="reviewer-session" data-testid="reviewer-session">Reviewed in this session: {reviewed}</p>
      {notice !== undefined ? <p className="reviewer-muted" role="status" data-testid="reviewer-notice">{notice}</p> : null}
      {saved !== undefined ? <p className="reviewer-saved" data-testid="reviewer-saved-feedback"><strong>Saved note for the last run</strong> {saved}</p> : null}
      {empty && skipped.length === 0 ? <p role="status" data-testid="reviewer-empty">Nothing is waiting for review.{counts !== null ? ` ${counts.done} done.` : ""}</p> : null}
      {held === undefined && noRuns ? <p role="status" className="reviewer-muted" data-testid="reviewer-empty-hint">{readOnly ? "This queue has no runs." : "This queue has no runs. Choose runs to add here, or use Add to review queue… in a run's ⋯ menu."}</p> : null}
      {held === undefined && noRuns && !readOnly && !picking ? <button type="button" className="button" data-variant="primary" onClick={() => setPicking(true)} disabled={addRefused !== null} title={addRefused ?? undefined} data-testid="reviewer-add-runs">Choose runs to add</button> : null}
      {empty && skipped.length > 0 ? <p role="status" data-testid="reviewer-end">You have reached the end of the queue. {skipped.length === 1 ? "1 run was skipped." : `${skipped.length} runs were skipped.`}</p> : null}
      {!empty && skipped.length > 0 ? (
        <button type="button" className="button" data-variant="secondary" aria-expanded={showSkipped} onClick={() => setShowSkipped((now) => !now)} data-testid="reviewer-skipped-toggle">Skipped ({skipped.length})</button>
      ) : null}
      {skippedProblem !== undefined ? <p className="problem" role="alert" data-testid="reviewer-skipped-problem">{skippedProblem}</p> : null}
      {held === undefined && problem !== undefined ? <p className="problem" role="alert" data-testid="reviewer-problem">{problem}</p> : null}
      {!readOnly && held === undefined && !nothingWaiting && !(empty && skipped.length > 0) ? (
        <div className="reviewer-actions">
          <button type="button" className="button" data-variant="primary" onClick={() => { void claimNext(); }} disabled={claiming || reviewRefused !== null} title={reviewRefused ?? undefined} data-testid="reviewer-claim">Review next run</button>
          <RefusedNote reason={reviewRefused} />
        </div>
      ) : null}
      {held !== undefined ? (
        <section ref={runSection} tabIndex={-1} className="reviewer-run" aria-label="Run to review" data-testid="reviewer-run">
          <p className="reviewer-position"><span className="reviewer-muted" data-testid="reviewer-position">{held.reopened !== undefined ? "Reviewed run" : passTotal === null ? `Run ${position}` : `Run ${position} of ${passTotal}`}</span>{" "}
            <strong data-testid="reviewer-run-title">{titles.get(held.runId) ?? runFallbackTitle(held.runId)}</strong></p>
          <dl>
            <dt>Agent</dt><dd data-testid="reviewer-run-agent">{entryNames.get(held.entry) ?? held.entry}</dd>
            <dt>Status</dt><dd>{capital(shown?.status || held.status)}</dd>
          </dl>
          {shown === undefined || shown.state === "loading" ? <p className="reviewer-muted">Loading the run…</p> : null}
          {shown?.state === "failed" ? <p className="problem" role="alert">The run could not be loaded.</p> : null}
          {shown?.state === "ready" ? (
            <>
              <h4>Input</h4>
              <Words reading={shown.input} id="reviewer-input" />
              <h4>Output</h4>
              {unfinished === undefined ? <Words reading={shown.output} id="reviewer-output" />
                : <p role="status" data-testid="reviewer-no-answer">{`No answer yet: ${unfinished}. There is nothing to rate; skip it, or look again when it has ended.`}</p>}
              <h4>Steps</h4>
              <ol className="reviewer-steps" data-testid="reviewer-steps">
                {shown.steps.map((step, index) => <li key={index}>{step.name}: {capital(step.status)}</li>)}
              </ol>
            </>
          ) : null}
          <button type="button" className="link-button" onClick={() => openRecordOver(held.runId, held.threadId)} data-testid="reviewer-open-run">Open the full run</button>
          {held.reopened !== undefined && readOnly ? <button type="button" className="button" data-variant="secondary" onClick={closeReopened} data-testid="reviewer-reopen-close">Close</button> : null}
        </section>
      ) : null}
      {held !== undefined && !readOnly ? (
        <div className="reviewer-form">
          {unfinished === undefined && criteria.map((criterion, index) => {
            const name = criterion.name;
            const rating = Object.hasOwn(ratings, name) ? ratings[name]! : "";
            const said = Object.hasOwn(comments, name) ? comments[name]! : "";
            const title = keys === null ? "Your verdict" : criterionTitle(name);
            const plainIds = keys === null;
            return (
              <fieldset className="reviewer-key-row" key={index}>
                <legend>{title}</legend>
                {criterion.scale === "thumbs" ? (
                  <div className="reviewer-thumbs">
                    <button type="button" className="button" aria-pressed={rating === "up"} onClick={() => rate(name, "up")} data-testid={plainIds ? "reviewer-up" : "reviewer-key-up"}>Thumbs up</button>
                    <button type="button" className="button" aria-pressed={rating === "down"} onClick={() => rate(name, "down")} data-testid={plainIds ? "reviewer-down" : "reviewer-key-down"}>Thumbs down</button>
                  </div>
                ) : (
                  <div className="reviewer-steps-group" role="radiogroup" aria-label={title}>
                    {FIVE_STEP_LABELS.map((label, step) => (
                      <label key={label} className="reviewer-step" data-checked={rating === String(step + 1)}>
                        <input type="radio" name={`${queue.id}-${index}-${name}`} value={String(step + 1)} checked={rating === String(step + 1)} onChange={() => rate(name, String(step + 1))} data-testid="reviewer-step" />
                        <span className="reviewer-step-number">{step + 1}</span> <span>{label}</span>
                      </label>
                    ))}
                  </div>
                )}
                {plainIds ? null : (
                  <label className="preset-field">{`Comment on ${title.toLowerCase()} (optional)`}
                    <textarea value={said} onChange={(event) => { const value = event.target.value; setProblem((now) => now === emptyForm ? undefined : now); setComments((now) => ({ ...now, [name]: value })); }} rows={2} data-testid="reviewer-key-comment" />
                  </label>
                )}
              </fieldset>
            );
          })}
          {unfinished === undefined && <label className="preset-field">{keys === null ? "Note (optional)" : "Overall note (optional)"}
            <textarea value={note} onChange={(event) => { const value = event.target.value; setProblem((now) => now === emptyForm ? undefined : now); setNote(value); }} rows={3} data-testid="reviewer-note" />
          </label>}
          {unfinished === undefined && <RightAnswerField value={right.text} onChange={(text) => { setProblem((now) => now === emptyForm ? undefined : now); setRight((now) => ({ ...now, text })); }} answer={shown?.state === "ready" && shown.output.kind === "text" && shown.output.text !== "" ? shown.output.text : undefined} testId="reviewer-correction" />}
          <div className="reviewer-actions" data-testid="reviewer-actions">
            {problem !== undefined ? <p ref={problemRef} className="problem reviewer-alert" role="alert" data-testid="reviewer-problem">{problem}</p> : null}
            {unfinished === undefined
              ? <button type="button" className="button" data-variant="primary" onClick={() => { void done(); }} disabled={lock} data-testid="reviewer-done">Done</button>
              : <button type="button" className="button" data-variant="primary" onClick={lookAgain} disabled={lock} data-testid="reviewer-look-again">Look again</button>}
            <button type="button" className="button" data-variant="secondary" onClick={skipThis} disabled={lock} data-testid="reviewer-skip">{held.reopened !== undefined ? "Cancel" : "Skip"}</button>
            {claimedByOther ? <button type="button" className="button" data-variant="secondary" onClick={skipThis} disabled={lock} data-testid="reviewer-another">Try another run</button> : null}
          </div>
          {unfinished === undefined && <p className="reviewer-hint" data-testid="reviewer-hint">{hint}</p>}
          {held.reopened === undefined ? <p className="reviewer-muted">Skipped runs stay in the queue. Find them under Skipped.</p> : null}
        </div>
      ) : null}
      {counts === null || counts.done > 0 || reviewed > 0 ? <ReviewedList queueId={queue.id} refresh={reviewed + corrected + byOthers} onReopen={reopen} /> : null}
      {skipped.length > 0 && (empty || showSkipped) ? (
        <section className="reviewer-skipped" aria-label={`Skipped runs (${skipped.length})`} data-testid="reviewer-skipped-list">
          <h4>Skipped runs</h4>
          <ul>
            {skipped.map((entry) => (
              <li key={entry.itemId}>
                <div className="reviewer-skipped-text">
                  <button type="button" className="link-button" data-testid="reviewer-skipped-open" onClick={() => openRecordOver(entry.run.id, entry.run.threadId ?? null)}><strong>{titles.get(entry.run.id) ?? runFallbackTitle(entry.run.id)}</strong></button>
                  <span className="reviewer-muted" data-testid="reviewer-skipped-detail">{(entry.run.entryId == null ? undefined : entryNames.get(entry.run.entryId)) ?? entry.run.entryId ?? entry.run.workflowId}, {relativeTime(entry.run.createdAt, Date.now())}</span>
                </div>
                {!readOnly ? <button type="button" className="button" data-variant="secondary" onClick={() => reviewSkipped(entry.itemId)} disabled={lock} data-testid="reviewer-review-skipped">Review this one</button> : null}
              </li>
            ))}
          </ul>
          {empty && !readOnly ? <button type="button" className="button" data-variant="primary" onClick={() => reviewSkipped(skipped[0]!.itemId)} disabled={lock} data-testid="reviewer-start-over">Start over with skipped runs</button> : null}
        </section>
      ) : null}
    </div>
  );
}

/** One input or output: messages (role and text), labelled fields or text; the raw JSON sits behind a Raw disclosure. */
function Words({ reading, id }: { readonly reading: Reading; readonly id: string }): ReactElement {
  return (
    <>
      <div className="reviewer-text" data-testid={id}>
        {reading.kind === "messages" ? (
          <ul className="reviewer-messages">{reading.messages.map((message, index) => <li key={index}><strong>{message.role}</strong> {message.text}</li>)}</ul>
        ) : reading.kind === "fields" ? (
          <dl className="reviewer-fields">{reading.fields.map((field, index) => <div key={index}><dt>{field.label}:</dt> <dd>{field.text}</dd></div>)}</dl>
        ) : reading.text}
      </div>
      {reading.raw !== "" ? <details className="reviewer-raw" data-testid={`${id.replace("reviewer-", "reviewer-raw-")}`}><summary>Raw</summary><pre>{reading.raw}</pre></details> : null}
    </>
  );
}
