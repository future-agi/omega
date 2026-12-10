// Add runs, inside one queue: the newest runs that have ended, ticked and added to this queue in place.
import { useEffect, useRef, useState, type ReactElement } from "react";
import type { StudioAnnotationQueue, StudioRunListItem } from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";
import { runFallbackTitle, useRunRowTitles } from "../runs/run-title.js";
import { useEntryNames } from "../presets/run-assistants.js";
import { addedWords, queueErrorWords } from "./queue-words.js";
import { relativeTime } from "./run-words.js";
import { own } from "../util/shared-guards.js";

const RECENT = 20;
/** Review queues hold runs that have ended. */
const ENDED = "succeeded,failed,cancelled,interrupted";


export function AddRunsPicker(props: {
  readonly queue: StudioAnnotationQueue;
  /** How many runs went into the queue. */
  readonly onAdded: (count: number) => void;
  /** Starts reviewing the queue's first waiting run. */
  readonly onReviewFirst: () => void;
  readonly onClose: () => void;
  /** Closes the sheet the picker sits in as the Runs page opens, so the page is not hidden under it. */
  readonly onLeave?: () => void;
}): ReactElement {
  const { queue, onAdded, onReviewFirst, onClose, onLeave } = props;
  const { connection, epoch } = useConnection();
  const [runs, setRuns] = useState<readonly StudioRunListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [problem, setProblem] = useState<string>();
  const [picked, setPicked] = useState<readonly string[]>([]);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ readonly words: string; readonly added: number }>();
  const live = useRef(true), resultRef = useRef<HTMLDivElement>(null);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  // Opening takes focus to the picker's heading: the button that opened it may be gone.
  useEffect(() => { if (typeof document !== "undefined") document.querySelector<HTMLElement>('[data-testid="reviewer-pick-heading"]')?.focus?.(); }, []);
  useEffect(() => {
    let current = true;
    setLoading(true); setProblem(undefined);
    connection.call((api) => api.listRuns({ status: ENDED, limit: RECENT })).then(
      (page) => { if (!current || !live.current) return; const list = own(page, "runs"); setRuns(Array.isArray(list) ? list as StudioRunListItem[] : []); setLoading(false); },
      (error: unknown) => { if (current && live.current) { setProblem(queueErrorWords(error)); setLoading(false); } }
    );
    return () => { current = false; };
  }, [connection, epoch]);
  useEffect(() => { if (result !== undefined) resultRef.current?.scrollIntoView?.({ block: "nearest" }); }, [result]);
  const titles = useRunRowTitles(runs), entryNames = useEntryNames();
  const toggle = (id: string, on: boolean) => { setResult(undefined); setPicked((now) => on ? (now.includes(id) ? now : [...now, id]) : now.filter((item) => item !== id)); };
  const count = picked.length;

  const add = async () => {
    if (busy || count === 0) return;
    setBusy(true); setProblem(undefined); setResult(undefined);
    try {
      const answer = await connection.call((api) => api.annotationQueues.addRuns(queue.id, [...picked]));
      if (!live.current) return;
      const added = typeof own(answer, "added") === "number" ? own(answer, "added") as number : 0;
      const skipped = Array.isArray(own(answer, "skipped")) ? own(answer, "skipped") as { runId: string; reason: string }[] : [];
      setResult({ words: addedWords(queue.name, added, skipped), added }); setPicked([]);
      if (added > 0) onAdded(added);
    } catch (error) {
      if (live.current) setProblem(queueErrorWords(error, "queues:add", connection.info));
    } finally {
      if (live.current) setBusy(false);
    }
  };

  return <section className="reviewer-pick" aria-label={`Add runs to ${queue.name}`} data-testid="reviewer-pick">
    <div className="reviewer-pick-head">
      <h4 tabIndex={-1} data-testid="reviewer-pick-heading">Add runs</h4>
      <button type="button" className="link-button" onClick={onClose} data-testid="reviewer-pick-close">Close</button>
    </div>
    <p className="reviewer-muted">{`Tick runs that have ended to add them to ${queue.name}. These are the ${String(RECENT)} newest. To find older runs, filter them in the Runs list.`}</p>
    {loading && problem === undefined ? <p className="reviewer-muted">Loading runs…</p> : null}
    {problem !== undefined ? <p className="problem" role="alert" data-testid="reviewer-pick-problem">{problem}</p> : null}
    {!loading && problem === undefined && runs.length === 0 ? <p className="reviewer-muted">There are no ended runs to add.</p> : null}
    {runs.length > 0 ? <ul className="reviewer-pick-list" aria-label="Recent runs">{runs.map((run) => {
      const title = titles.get(run.id) ?? runFallbackTitle(run.id);
      return <li key={run.id}>
        <label className="reviewer-pick-row">
          <input type="checkbox" checked={picked.includes(run.id)} onChange={(event) => toggle(run.id, event.target.checked)} data-testid="reviewer-pick-run" data-run-id={run.id} />
          <span className="reviewer-pick-text"><strong>{title}</strong>
            <span className="reviewer-muted" data-testid="reviewer-pick-detail">{(run.entryId == null ? undefined : entryNames.get(run.entryId)) ?? run.entryId ?? run.workflowId}, {relativeTime(run.createdAt, Date.now())}</span></span>
        </label>
      </li>;
    })}</ul> : null}
    {runs.length > 0 ? <button type="button" className="button" data-variant="primary" disabled={busy || count === 0} onClick={() => { void add(); }} data-testid="reviewer-pick-add">
      {busy ? "Adding…" : count === 0 ? `Tick runs to add to ${queue.name}` : `Add ${String(count)} ${count === 1 ? "run" : "runs"} to ${queue.name}`}</button> : null}
    {result !== undefined ? <div ref={resultRef} className="reviewer-pick-result" role="status" data-testid="reviewer-pick-result">
      <span>{result.words}</span>
      {result.added > 0 ? <button type="button" className="link-button" onClick={onReviewFirst} data-testid="reviewer-pick-review-first">Start reviewing</button> : null}
    </div> : null}
    <a className="link-button" href="#/runs" onClick={onLeave} data-testid="reviewer-pick-runs">Open the Runs list</a>
  </section>;
}
