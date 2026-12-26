// Inline picker that adds runs to a review queue: choose a queue (or make a new one by name), then add.
import { useEffect, useRef, useState, type ReactElement } from "react";
import type { StudioAnnotationQueue } from "@omega/studio-protocol/client";
import { refusedReason } from "../connection/caller-may.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { RefusedNote } from "../connection/RefusedNote.js";
import { openStudioDrawer } from "../interrupts/drawer-events.js";
import { addedWords, leftOutWords, queueErrorWords, queueNameProblem } from "./queue-words.js";
import { ownOf } from "../util/shared-guards.js";
import "../presets/presets.css";
import "./add-to-queue.css";

const NEW = "__new__";
const PAGE = 100;
const MAX_PAGES = 5;

const codeOf = (error: unknown) => typeof error === "object" && error !== null && Object.hasOwn(error, "code") ? (error as { code: unknown }).code : undefined;
/** A failed list shows the server's own text (a missing route says so); other failures use plain words. */
function listWords(error: unknown): string {
  if (typeof error === "object" && error !== null && Object.hasOwn(error, "message") && typeof (error as { message: unknown }).message === "string"
    && codeOf(error) === "not_found") return (error as { message: string }).message;
  return queueErrorWords(error);
}

export function AddToQueue(props: {
  readonly runIds: readonly string[];
  /** `queueId`: the queue the runs went into, to link the words to its first run. */
  readonly onDone?: (result: string, queueId: string) => void;
  /** Run id to the names of the queues already holding it; runs already in the chosen queue are left out of the add. */
  readonly queued?: ReadonlyMap<string, readonly string[]>;
  /** The runs among `runIds` that have not ended: they have no answer to review and are left out. */
  readonly unfinished?: ReadonlySet<string>;
}): ReactElement {
  const queuedIn = ownOf(props, "queued");
  const onDone = ownOf(props, "onDone");
  const { connection, epoch, gate } = useConnection();
  const ready = gate.kind === "ready";
  const [queues, setQueues] = useState<readonly StudioAnnotationQueue[]>([]);
  const [loading, setLoading] = useState(true);
  const [chosen, setChosen] = useState<string>();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [result, setResult] = useState<{ readonly words: string; readonly queueId: string; readonly added: number }>();
  const live = useRef(true), resultRef = useRef<HTMLDivElement>(null);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  // The confirmation is brought into view clear of a pinned bar or header (its scroll margins, add-to-queue.css).
  useEffect(() => { if (result !== undefined) resultRef.current?.scrollIntoView?.({ block: "nearest" }); }, [result]);

  useEffect(() => {
    if (!ready) return;
    let current = true;
    setLoading(true); setProblem(undefined);
    (async () => {
      const found: StudioAnnotationQueue[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < MAX_PAGES; page++) {
        const at: string | null = cursor;
        const answer: { items: readonly StudioAnnotationQueue[]; nextCursor: string | null } = await connection.call((api) => api.annotationQueues.list({ limit: PAGE, ...(at === null ? {} : { cursor: at }) }));
        found.push(...(ownOf(answer, "items") ?? []));
        cursor = ownOf(answer, "nextCursor") ?? null;
        if (cursor === null) break;
      }
      return found;
    })().then(
      (found) => { if (current && live.current) { setQueues(found); setLoading(false); } },
      (error: unknown) => { if (current && live.current) { setProblem(listWords(error)); setLoading(false); } }
    );
    return () => { current = false; };
  }, [connection, epoch, ready]);

  // What the caller's list (info.caller.may) refuses is off here, with the reason (caller-controls.ts): adding runs, and making a queue for them.
  const addRefused = refusedReason(connection.info, "queues:add"), createRefused = refusedReason(connection.info, "queues:create");
  const none = queues.length === 0;
  const selected = chosen ?? (queues[0]?.id ?? NEW);
  const creating = none || selected === NEW;
  const chosenName = creating ? undefined : queues.find((queue) => queue.id === selected)?.name;
  const unfinished = ownOf(props, "unfinished");
  const ended = unfinished === undefined ? props.runIds : props.runIds.filter((id) => !unfinished.has(id));
  const leftOut = props.runIds.length - ended.length;
  const runIds = chosenName === undefined || queuedIn === undefined ? ended : ended.filter((id) => !(queuedIn.get(id) ?? []).includes(chosenName));
  const already = ended.length - runIds.length;
  const count = runIds.length;
  const label = `Add ${count} ${count === 1 ? "run" : "runs"} to queue`;
  const refused = addRefused ?? (creating ? createRefused : null);
  const canAdd = ready && !loading && !busy && count > 0 && refused === null && (!creating || name.trim() !== "");

  const add = async () => {
    if (!canAdd) return;
    const badName = creating ? queueNameProblem(name.trim()) : undefined;
    if (badName !== undefined) { setProblem(badName); return; }
    setBusy(true); setProblem(undefined); setResult(undefined);
    let target = creating ? undefined : selected;
    let targetName = chosenName ?? name.trim();
    // The step a refusal (403) is about: making the queue, or adding the runs to it.
    let step: "queues:create" | "queues:add" = "queues:create";
    try {
      if (target === undefined) {
        const made = await connection.call((api) => api.annotationQueues.create({ name: name.trim() }));
        if (!live.current) return;
        target = made.id; targetName = made.name;
        setQueues((shown) => [...shown, made]); setChosen(made.id); setName("");
      }
      const id = target;
      step = "queues:add";
      const answer = await connection.call((api) => api.annotationQueues.addRuns(id, [...runIds]));
      if (!live.current) return;
      const added = ownOf(answer, "added") ?? 0;
      const words = `${addedWords(targetName, added, ownOf(answer, "skipped") ?? [], already)}${leftOut === 0 ? "" : ` ${leftOutWords(leftOut)}`}`;
      setResult({ words, queueId: id, added });
      if (added > 0) onDone?.(words, id);
    } catch (error) {
      if (live.current) setProblem(queueErrorWords(error, step, connection.info));
    } finally {
      if (live.current) setBusy(false);
    }
  };

  return <div className="add-to-queue">
    {loading && problem === undefined && <><p className="muted">Loading queues…</p>
      <label className="aq-field">Queue
        <select className="field" data-testid="aq-select" value="" disabled onChange={() => undefined}><option value="">Loading…</option></select></label></>}
    {!loading && none && problem === undefined && <p className="sheet-text">{createRefused === null ? "There are no review queues. Create one:" : "There are no review queues."}</p>}
    {!loading && !none && <label className="aq-field">Queue
      <select className="field" data-testid="aq-select" value={selected} onChange={(event) => { setChosen(event.target.value); setProblem(undefined); }}>
        {queues.map((queue) => <option key={queue.id} value={queue.id}>{queue.name}</option>)}
        <option value={NEW} disabled={createRefused !== null}>New queue…</option>
      </select></label>}
    {!loading && creating && createRefused === null && <label className="aq-field">New queue name
      <input className="field" type="text" data-testid="aq-new-name" value={name} maxLength={128} autoComplete="off"
        onChange={(event) => setName(event.target.value)} /></label>}
    {problem !== undefined && <p className="form-problem" role="alert">{problem}</p>}
    {leftOut > 0 && result === undefined && <p className="muted" data-testid="aq-left-out">{leftOutWords(leftOut)}</p>}
    {!loading && already > 0 && <p className="muted" data-testid="aq-already">{`${already} already in this queue`}</p>}
    {!loading && <button type="button" className="button aq-add" data-testid="aq-add" disabled={!canAdd} title={refused ?? undefined} onClick={() => { void add(); }}>{label}</button>}
    {!loading && <RefusedNote reason={refused} />}
    {result !== undefined && <div ref={resultRef} className="muted aq-result" role="status" data-testid="aq-result"><span>{result.words}</span>
      {result.added > 0 && <button type="button" className="link-button" data-testid="aq-review-first" onClick={() => openStudioDrawer("review", result.queueId)}>Start reviewing</button>}</div>}
  </div>;
}
