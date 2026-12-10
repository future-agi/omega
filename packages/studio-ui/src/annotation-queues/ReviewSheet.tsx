// The Review sheet (opened from the ... menu): lists the project's review queues, makes and deletes them, and opens
// the reviewer for one. Counts are shown only when the server sends them (a scoped caller gets none).

import { useEffect, useRef, useState, type ReactElement } from "react";
import { parseStudioAnnotationQueueRequest, type StudioAnnotationQueue } from "@omega/studio-protocol/client";
import { STUDIO_ANNOTATION_QUEUE_NAME_PATTERN } from "@omega/studio-protocol/client";
import type { DrawerProps } from "../app/registry.js";
import { useModalFocus } from "../app/useModalFocus.js";
import { refusedReason } from "../connection/caller-may.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { RefusedNote } from "../connection/RefusedNote.js";
import { QueueReviewer } from "./QueueReviewer.js";
import { queueErrorWords, reviewedWords } from "./queue-words.js";
import { criterionKey, criterionNameFrom, criterionTitle, parseCriterion, type Scale } from "./queue-scales.js";
import "../presets/presets.css";
import "./review.css";
import { ownsModalFocus } from "../app/modal-stack.js";

const PAGE_SIZE = 50;
const NAME_RULE = "A queue name is 1 to 128 letters, digits, spaces or . _ : -, starting with a letter or digit.";
const nameOk = RegExp.prototype.test.bind(new RegExp(STUDIO_ANNOTATION_QUEUE_NAME_PATTERN));
const own = <T extends object, K extends keyof T>(value: T, key: K): T[K] | undefined => Object.hasOwn(value, key) ? value[key] : undefined;

const MAX_CRITERIA = 20;
const NAME_HELP = "Use letters, digits, spaces, dots or dashes.";
interface Row { readonly id: number; readonly text: string; readonly scale: Scale }

function criteriaWords(queue: StudioAnnotationQueue): string | undefined {
  const keys = own(queue, "feedbackKeys");
  if (!Array.isArray(keys) || keys.length === 0) return undefined;
  const parts = keys.filter((key): key is string => typeof key === "string").map(parseCriterion)
    .map((item) => `${criterionTitle(item.name)} (${item.scale === "1-5" ? "1 to 5" : "thumbs"})`);
  return parts.length === 0 ? undefined : `Rates: ${parts.join(", ")}`;
}

/** Runs waiting for review, when the server sends counts (a scoped caller gets none, so nothing is assumed). */
function waitingNow(queue: StudioAnnotationQueue): number {
  const counts = own(queue, "counts");
  return counts === null || counts === undefined ? 0 : counts.pending;
}

type SheetProps = Pick<DrawerProps, "close"> & {
  readonly readOnly?: boolean;
  /** A queue id: that queue opens on its first waiting run (an "Added N to …" link). */
  readonly focus?: string | undefined;
};
type Refused = { readonly id: string; readonly message: string; readonly canForce: boolean };

function countWords(queue: StudioAnnotationQueue): string | undefined {
  const counts = own(queue, "counts");
  if (counts === null || counts === undefined) return undefined;
  return `${reviewedWords(counts)} - ${counts.pending} to review`;
}

export function ReviewSheet(props: SheetProps): ReactElement {
  const { close } = props;
  const readOnly = Object.hasOwn(props, "readOnly") && props.readOnly === true;
  const { connection, epoch, gate } = useConnection();
  const ready = gate.kind === "ready";
  const [rows, setRows] = useState<readonly StudioAnnotationQueue[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [problem, setProblem] = useState<string>();
  const [opened, setOpened] = useState<StudioAnnotationQueue>();
  const [starting, setStarting] = useState(false);
  const wanted = useRef(Object.hasOwn(props, "focus") && typeof props.focus === "string" && props.focus !== "" ? props.focus : undefined);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState(""), [description, setDescription] = useState(""), [instructions, setInstructions] = useState(""), [criteria, setCriteria] = useState<readonly Row[]>([{ id: 0, text: "", scale: "thumbs" }]);
  const nextRow = useRef(1);
  const [formProblem, setFormProblem] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [confirming, setConfirming] = useState<string>();
  const [deleting, setDeleting] = useState<string>();
  const [refused, setRefused] = useState<Refused>();
  const root = useRef<HTMLDivElement>(null), heading = useRef<HTMLHeadingElement>(null), active = useRef(true), reads = useRef(0);
  useModalFocus(root, close);
  useEffect(() => { active.current = true; if (ownsModalFocus(root.current)) heading.current?.focus(); return () => { active.current = false; }; }, []);
  // What the caller's list (info.caller.may) refuses is off where it shows, with the reason (caller-controls.ts).
  const createRefused = refusedReason(connection.info, "queues:create"), deleteRefused = refusedReason(connection.info, "queues:delete");
  const newQueue = <><button type="button" className="button" data-testid="queues-new" disabled={createRefused !== null} title={createRefused ?? undefined} onClick={() => setCreating(true)}>New queue</button>
    <RefusedNote reason={createRefused} /></>;

  const read = (cursor: string | undefined) => {
    const id = ++reads.current;
    setLoading(true); setProblem(undefined);
    connection.call((api) => api.annotationQueues.list({ limit: PAGE_SIZE, ...(cursor === undefined ? {} : { cursor }) })).then(
      (page) => {
        if (!active.current || id !== reads.current) return;
        const items = Object.hasOwn(page, "items") && Array.isArray(page.items) ? page.items : [];
        setRows((shown) => cursor === undefined ? items : [...shown, ...items.filter((item) => !shown.some((row) => row.id === item.id))]);
        setNext(Object.hasOwn(page, "nextCursor") && typeof page.nextCursor === "string" ? page.nextCursor : null);
        setLoading(false);
        const asked = wanted.current, found = asked === undefined ? undefined : items.find((item) => item.id === asked);
        wanted.current = undefined;
        if (found !== undefined) { setOpened(found); setStarting(true); }
      },
      (error: unknown) => { if (active.current && id === reads.current) { setProblem(queueErrorWords(error)); setLoading(false); } }
    );
  };
  useEffect(() => { if (ready && opened === undefined) read(undefined); }, [ready, epoch, opened === undefined]); // eslint-disable-line react-hooks/exhaustive-deps

  const submit = async () => {
    if (saving || !ready) return;
    const trimmed = name.trim();
    if (trimmed === "" || !nameOk(trimmed)) { setFormProblem(`${NAME_RULE} Please change the name.`); return; }
    const keyList: string[] = [], seen = new Set<string>();
    for (const row of criteria) {
      if (row.text.trim() === "") continue;
      const made = criterionNameFrom(row.text);
      if (made === undefined) { setFormProblem(`"${row.text.trim()}" cannot be used. ${NAME_HELP}`); return; }
      if (seen.has(made.toLowerCase())) { setFormProblem(`"${row.text.trim()}" is listed more than once. Each thing to rate can appear only once.`); return; }
      seen.add(made.toLowerCase());
      keyList.push(criterionKey({ name: made, scale: row.scale }));
    }
    const body = {
      name: trimmed,
      ...(description.trim() === "" ? {} : { description: description.trim() }),
      ...(instructions.trim() === "" ? {} : { instructions: instructions.trim() }),
      ...(keyList.length === 0 ? {} : { feedbackKeys: keyList })
    };
    try { parseStudioAnnotationQueueRequest(body); } catch { setFormProblem("Some of what you entered is not allowed. Check the fields and try again."); return; }
    setSaving(true); setFormProblem(undefined);
    try {
      const made = await connection.call((api) => api.annotationQueues.create(body));
      if (!active.current) return;
      setRows((shown) => [made, ...shown.filter((row) => row.id !== made.id)]);
      setCreating(false); setName(""); setDescription(""); setInstructions(""); setCriteria([{ id: nextRow.current++, text: "", scale: "thumbs" }]);
    } catch (error) {
      if (active.current) setFormProblem(queueErrorWords(error, "queues:create", connection.info));
    } finally {
      if (active.current) setSaving(false);
    }
  };

  const editRow = (id: number, patch: Partial<Pick<Row, "text" | "scale">>) => setCriteria((shown) => shown.map((row) => row.id === id ? { ...row, ...patch } : row));
  const addRow = () => setCriteria((shown) => shown.length >= MAX_CRITERIA ? shown : [...shown, { id: nextRow.current++, text: "", scale: "thumbs" }]);
  const removeRow = (id: number) => setCriteria((shown) => shown.length <= 1 ? [{ id: nextRow.current++, text: "", scale: "thumbs" }] : shown.filter((row) => row.id !== id));

  const remove = async (queue: StudioAnnotationQueue, force: boolean) => {
    if (deleting !== undefined) return;
    setDeleting(queue.id); setRefused(undefined);
    try {
      await connection.call((api) => api.annotationQueues.delete(queue.id, force ? { force: true } : {}));
      if (!active.current) return;
      setRows((shown) => shown.filter((row) => row.id !== queue.id));
      setConfirming(undefined);
      heading.current?.focus();
    } catch (error) {
      if (!active.current) return;
      const code = typeof error === "object" && error !== null && Object.hasOwn(error, "code") ? (error as { code: unknown }).code : undefined;
      // Only a caller who can see counts may force a delete; a scoped caller is never offered it.
      const waiting = code === "queue_not_empty" && queue.counts !== null && queue.counts !== undefined ? queue.counts.pending : 0;
      const message = waiting > 0 ? `${queue.name} still has ${waiting} ${waiting === 1 ? "run" : "runs"} waiting for review. Nothing was deleted. Choose Delete anyway to remove the queue and its waiting items; the runs stay.` : queueErrorWords(error, "queues:delete", connection.info);
      setRefused({ id: queue.id, message, canForce: !force && code === "queue_not_empty" && own(queue, "counts") !== null && own(queue, "counts") !== undefined });
    } finally {
      if (active.current) setDeleting(undefined);
    }
  };

  if (opened !== undefined) {
    return <div className="sheet-backdrop" onClick={close}>
      <div ref={root} className="sheet preset-sheet review-sheet" role="dialog" aria-modal="true" aria-labelledby="review-title" onClick={(event) => event.stopPropagation()}>
        <header className="preset-sheet-head"><div><h2 ref={heading} tabIndex={-1} id="review-title" className="sheet-title">Review</h2></div>
          <button className="button" type="button" data-testid="queues-close" onClick={close}>Close</button></header>
        <div className="review-content">
          <QueueReviewer queue={opened} onBack={() => { setOpened(undefined); setStarting(false); }} onLeave={close} {...(readOnly ? { readOnly: true } : {})} {...(starting ? { start: true } : {})} />
        </div>
      </div>
    </div>;
  }

  return <div className="sheet-backdrop" onClick={close}>
    <div ref={root} className="sheet preset-sheet review-sheet" role="dialog" aria-modal="true" aria-labelledby="review-title" onClick={(event) => event.stopPropagation()}>
      <header className="preset-sheet-head"><div><h2 ref={heading} tabIndex={-1} id="review-title" className="sheet-title">Review</h2>
        <p className="sheet-text">Review queues hold runs for people to look over and leave feedback on.</p></div>
        <button className="button" type="button" data-testid="queues-close" onClick={close}>Close</button></header>
      <div className="review-content">
        {!readOnly && !creating && rows.length > 0 && <div>{newQueue}</div>}
        {!readOnly && creating && <form className="review-form" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
          <label>Name
            <input className="field" data-testid="queue-name" value={name} maxLength={128} onChange={(event) => setName(event.target.value)} /></label>
          <p className="quiet">{NAME_RULE} A queue is a list of runs that people check one by one.</p>
          <label>Description (optional)
            <input className="field" data-testid="queue-description" value={description} onChange={(event) => setDescription(event.target.value)} /></label>
          <label>Instructions for reviewers (optional)
            <textarea className="field" data-testid="queue-instructions" value={instructions} onChange={(event) => setInstructions(event.target.value)} /></label>
          <fieldset className="review-criteria">
            <legend>What should reviewers rate?</legend>
            <p className="quiet">Add one line for each thing a reviewer judges, such as Helpful or Correct. Leave it empty for a simple thumbs up or down.</p>
            {criteria.map((row, index) => <div key={row.id} className="review-criterion" data-testid="criterion-row">
              <label>What to rate
                <input className="field" data-testid="criterion-label" value={row.text} maxLength={100} placeholder="For example: Helpful" onChange={(event) => editRow(row.id, { text: event.target.value })} /></label>
              <label>Scale
                <select className="field" data-testid="criterion-scale" aria-label={`Scale for line ${String(index + 1)}`} value={row.scale} onChange={(event) => editRow(row.id, { scale: event.target.value === "1-5" ? "1-5" : "thumbs" })}>
                  <option value="thumbs">Thumbs up or down</option>
                  <option value="1-5">1 to 5 (Poor to Excellent)</option>
                </select></label>
              <button type="button" className="button" data-variant="secondary" data-testid="criterion-remove" onClick={() => removeRow(row.id)}>Remove</button>
            </div>)}
            {criteria.length >= MAX_CRITERIA && <p className="quiet" role="status">You can rate up to {MAX_CRITERIA} things. That is the limit.</p>}
            <button type="button" className="button" data-variant="secondary" data-testid="criterion-add" disabled={criteria.length >= MAX_CRITERIA} onClick={addRow}>Add another</button>
          </fieldset>
          {formProblem !== undefined && <p className="form-problem" role="alert">{formProblem}</p>}
          <div className="sheet-actions">
            <button type="button" className="button" data-testid="queue-create" disabled={saving} onClick={() => { void submit(); }}>{saving ? "Creating…" : "Create queue"}</button>
            <button type="button" className="button" data-variant="secondary" data-testid="queue-cancel" onClick={() => { setCreating(false); setFormProblem(undefined); }}>Cancel</button>
          </div></form>}
        {problem !== undefined && <div><p className="form-problem" role="alert">{problem}</p>
          <button type="button" className="button" data-variant="secondary" data-testid="queues-retry" onClick={() => read(undefined)}>Retry</button></div>}
        {!loading && problem === undefined && rows.length === 0 && <div>
          <p className="muted">No review queues.</p>
          <p className="sheet-text">A queue is a list of runs that people check one by one and leave feedback on.</p>
          {!readOnly && !creating && <div>{newQueue}</div>}
        </div>}
        <ul className="review-list" aria-label="Review queues">{rows.map((queue) => {
          const counts = countWords(queue), text = own(queue, "description");
          const busy = deleting === queue.id;
          return <li key={queue.id} className="review-item" data-testid="queues-row" data-queue-id={queue.id}>
            <span className="review-item-name">{queue.name}</span>
            {text !== null && text !== undefined && <span className="quiet">{text}</span>}
            {criteriaWords(queue) !== undefined && <span className="quiet">{criteriaWords(queue)}</span>}
            {counts !== undefined && <span className="quiet">{counts}</span>}
            <div className="review-item-actions">
              <button type="button" className="button" data-testid="queue-review" onClick={() => { setOpened(queue); setStarting(false); setConfirming(undefined); setRefused(undefined); }}>Review</button>
              {!readOnly && confirming !== queue.id && <><button type="button" className="link-button" data-testid="queue-delete" disabled={deleteRefused !== null} title={deleteRefused ?? undefined}
                onClick={() => { setConfirming(queue.id); setRefused(undefined); }}>Delete</button><RefusedNote reason={deleteRefused} /></>}
            </div>
            {!readOnly && confirming === queue.id && <div role="group" aria-label="Confirm delete">
              <p className="sheet-text">Delete this queue? Kept: each run and the feedback on it (scores, comments and notes). Removed: the queue, its list of runs and their review status.{waitingNow(queue) > 0 && ` ${String(waitingNow(queue))} ${waitingNow(queue) === 1 ? "run" : "runs"} still waiting for review ${waitingNow(queue) === 1 ? "is" : "are"} removed from the queue; the runs stay.`} This can't be undone.</p>
              {refused?.id === queue.id && <p className="form-problem" role="alert">{refused.message}</p>}
              <div className="sheet-actions">
                {busy && <span className="muted" role="status">Deleting…</span>}
                {!busy && refused?.id !== queue.id && <button type="button" className="button" data-variant="danger" data-testid="queue-delete-confirm" onClick={() => { void remove(queue, waitingNow(queue) > 0); }}>Delete queue</button>}
                {!busy && refused?.id === queue.id && refused.canForce && <button type="button" className="button" data-variant="danger" data-testid="queue-delete-force" onClick={() => { void remove(queue, true); }}>Delete anyway</button>}
                {!busy && <button type="button" className="button" data-variant="secondary" data-testid="queue-delete-keep" onClick={() => { setConfirming(undefined); setRefused(undefined); }}>Keep it</button>}
              </div></div>}
          </li>;
        })}</ul>
        {loading && problem === undefined && <p className="muted">Loading queues…</p>}
        {!loading && next !== null && <button type="button" className="button" data-variant="secondary" data-testid="queues-more" onClick={() => read(next)}>Load more</button>}
      </div>
    </div>
  </div>;
}
