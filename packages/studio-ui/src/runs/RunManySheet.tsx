// Run several inputs: one background run per pasted line, without a conversation (`POST /studio/v1/runs/batch`).
// One concern: the text, the one batch it sends and the runs it started. Every line is held against the agent's declared
// input before Run is there (batch-inputs.ts), so a wrong line starts nothing. The server parses every item before starting
// any, so a refused line starts nothing either; any other failure may have started some, which is why one idempotency key
// is kept per body and reused on a retry (a retry then starts nothing twice). The runs it started say how they stand as the
// project's change stream tells it, and are there again when the sheet is opened anew (last-batch.ts).

import { useRef, useState, type ReactElement } from "react";
import { StudioClientError, type StudioInfo, type StudioPresetRef, type StudioRunPolicy } from "@omega/studio-protocol/client";
import { useModelGateContext } from "../add-model/useModelGate.js";
import { SheetClose } from "../app/chunk-frame.js";
import { useProject } from "../changes/ProjectProvider.js";
import { useModalFocus } from "../app/useModalFocus.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { maxBodyBytes } from "../connection/request-limit.js";
import { refusedOnAttempt, useCallerRefusal } from "../connection/caller-may.js";
import { RefusedNote } from "../connection/RefusedNote.js";
import { composerShape, inputSummary, type InputSchema } from "../input/composer-shape.js";
import { fieldsHint, schemaField } from "../input/json-fit.js";
import "../presets/presets.css";
import { useRecallList } from "../input/recall.js";
import type { Json } from "../state/json-patch.js";
import { entryRunBody } from "../threads/run-target.js";
import { batchInputs } from "./batch-inputs.js";
import { batchLooks, batchWords, keepBatch, lastBatch, type Batch } from "./last-batch.js";

export interface RunManySheetProps {
  readonly entryId: string;
  /** The agent's name, as the page says it. */
  readonly agent: string;
  /** The agent's input schema: undefined while it is being read, null when it declares none. */
  readonly schema: InputSchema | null | undefined;
  readonly policy: StudioRunPolicy;
  /** The tracing project (name) every run is recorded into; absent records them in none. */
  readonly project?: string | undefined;
  readonly preset: StudioPresetRef | null | undefined;
  readonly close: () => void;
  /** Opens a started run; without it the list is plain text. */
  readonly openRun?: ((runId: string) => void) | undefined;
}

const TOO_LARGE = "These inputs are too large to send together. Send fewer at once.";

/** The sentence for a refused or failed batch: a 403 in the role's words (caller-may.ts), as the Run button off for it says. */
export function batchRefusal(error: unknown, info?: StudioInfo): string {
  const role = refusedOnAttempt(error, "runs:create", info);
  if (role !== undefined) return role;
  const message = (error instanceof Error ? error.message : String(error)).replace(/\.$/, "");
  if (error instanceof StudioClientError && error.details !== undefined && Object.hasOwn(error.details, "path")) {
    const match = /^\$\.runs\[(\d+)\]/.exec(String(error.details.path));
    if (match !== null) return `Input ${Number(match[1]) + 1}: ${message}. Nothing was started; fix that line and run again.`;
  }
  return `Couldn't start every run: ${message}. Some may have started already; Run again sends the same inputs without starting those twice.`;
}

export function RunManySheet({ entryId, agent, schema, policy, preset, project, close, openRun }: RunManySheetProps): ReactElement {
  const root = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useModalFocus(root, close);
  const { connection } = useConnection();
  const list = useRecallList(entryId);
  // Starting the runs is off, with the reason, for a caller the server's list refuses starting runs without a conversation.
  const refused = useCallerRefusal("runs:create");
  const gate = useModelGateContext();
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  const [started, setStarted] = useState<Batch | undefined>(() => lastBatch(list));
  const { project: live } = useProject();
  const looks = started === undefined ? [] : batchLooks(started, live.runs);
  const busy = useRef(false);
  const kept = useRef<{ body: string; key: string } | undefined>(undefined);
  const shape = composerShape(schema);
  const field = shape.kind === "message" ? undefined : schemaField(schema ?? null);
  const hint = fieldsHint(agent, field);
  const parsed = batchInputs(text, shape, field);
  const parsedInputs = "inputs" in parsed ? parsed.inputs : undefined;

  const change = (value: string) => { setText(value); setProblem(undefined); setStarted(undefined); };
  const send = async () => {
    if (parsedInputs === undefined || busy.current) return;
    busy.current = true;
    try { await sendBatch(parsedInputs); } finally { busy.current = false; }
  };
  const sendBatch = async (inputs: readonly Json[]) => {
    const runs = inputs.map((input) => entryRunBody(entryId, input, { kind: "stateless" }, { policy, preset, project }));
    setProblem(undefined);
    if (gate.beforeSend !== undefined) {
      const go = await gate.beforeSend({ id: entryId, label: agent }).catch(() => true);
      if (!go) return;
    }
    const body = JSON.stringify({ runs });
    const max = maxBodyBytes(connection.info);
    if (max !== undefined && new TextEncoder().encode(body).byteLength > max) { setProblem(TOO_LARGE); return; }
    // One key per body: the same body is a retry, an edited one is new work.
    const canonical = JSON.stringify(runs);
    if (kept.current?.body !== canonical) kept.current = { body: canonical, key: globalThis.crypto.randomUUID() };
    const key = kept.current.key;
    setSending(true);
    try {
      const result = await connection.call((api) => api.runBatch(runs, { idempotencyKey: key }));
      const begun = Object.hasOwn(result, "runs") && Array.isArray(result.runs) ? result.runs : [];
      kept.current = undefined;
      const batch = { inputs, runs: begun };
      keepBatch(list, batch);
      setStarted(batch);
    } catch (error) {
      setProblem(batchRefusal(error, connection.info));
    } finally { setSending(false); }
  };

  const message = shape.kind === "message";
  const shownProblem = problem ?? (text.trim() !== "" && "problem" in parsed ? parsed.problem : undefined);
  const count = parsedInputs?.length ?? 0;
  return (
    <div className="sheet-backdrop" onClick={close}>
      <div ref={root} className="sheet preset-sheet" role="dialog" aria-modal="true" aria-labelledby="run-many-title" onClick={(e) => e.stopPropagation()}>
        <header className="preset-sheet-head"><div><h2 ref={heading} tabIndex={-1} id="run-many-title" className="sheet-title">Run several inputs</h2>
          <p className="sheet-text">Each line starts its own run of {agent}, in the background and without a chat.</p></div>
          <SheetClose label="Close" testId="run-many-close" close={close} /></header>
        {schema === undefined ? <p className="muted">Reading {agent}&apos;s input…</p> : (
          <>
            <label className="field-label" htmlFor="run-many-inputs">{message ? "One input per line" : "One JSON input per line"}</label>
            <textarea id="run-many-inputs" className="run-many-inputs" data-testid="run-many-inputs" rows={8} value={text} onChange={(e) => change(e.target.value)}
              aria-invalid={shownProblem !== undefined || undefined} aria-describedby={shownProblem !== undefined ? "run-many-problem" : hint !== undefined ? "run-many-takes" : undefined} />
            {hint !== undefined && <p id="run-many-takes" className="muted" data-testid="run-many-takes">{hint}</p>}
            {shownProblem !== undefined && <p id="run-many-problem" className="form-problem" role="alert" data-testid="run-many-problem">{shownProblem}</p>}
            {sending ? <span className="muted" role="status">Starting runs…</span>
              : parsedInputs !== undefined && started === undefined && (
                <>
                  <button type="button" className="button" data-testid="run-many-start" disabled={refused !== null} title={refused ?? undefined} onClick={() => { void send(); }}>
                    {count === 1 ? "Run 1 input" : `Run ${count} inputs`}
                  </button>
                  <RefusedNote reason={refused} />
                </>
              )}
            {started !== undefined && (
              <>
                <p className="muted" role="status" data-testid="run-many-notice">
                  {started.runs.length === 1 ? "Started 1 run." : `Started ${started.runs.length} runs.`} Now: {batchWords(looks)}. Open one to follow it.
                </p>
                <ul aria-label="Started runs">
                  {started.runs.map((run, index) => {
                    const label = `Input ${index + 1} · ${inputSummary(started.inputs[index]).text} · Run ${run.id.slice(-8)} · ${looks[index]!.word}`;
                    return (
                      <li key={run.id}>
                        {openRun === undefined ? label : (
                          <button type="button" className="link-button" data-testid="run-many-run" data-run-id={run.id}
                            onClick={() => { close(); openRun(run.id); }}>{label}</button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}
