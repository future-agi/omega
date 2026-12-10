// "Keep as a test" on a step (the step view, in a turn): one quiet link that opens a small form, the tests' name (this
// agent's existing ones are offered, a new name makes one), the test itself in the JSON editor, and Keep. The test is the
// step's turn: what the turn was given and the answer it gave (the server's datasets/from-step.ts, read first through
// previewDatasetRow so it can be edited), so running it sends the agent the same input again. Kept as shown, the
// server keeps the turn itself; edited, it keeps the edit, still kept from that step. Keep is shown only when it can
// act (a name, and JSON that reads); the answer says where it went and how many tests it now holds.

import { useEffect, useState, type FormEvent, type ReactElement } from "react";
import { STUDIO_DATASET_NAME_PATTERN, type StudioDatasetRowPreview, type StudioDatasetRowRequest } from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";
import { agentDatasets } from "./test-words.js";
import { readTestRow, sameJson, testRowText, TestRowEditor, type TestRowText } from "./TestRowEditor.js";
import { refusedProps, useDatasetList, useDatasetRefusal, useDatasetWrite } from "./useDatasets.js";
import { RefusedNote } from "../connection/RefusedNote.js";
import "./datasets.css";

export interface AddToDatasetProps {
  readonly entryId: string;
  readonly runId: string;
  readonly nodeId: string;
  readonly superstep: number;
}

const LAST_KEY = "omega-studio-dataset";

/** The row the step would make, for the step it was read for (the panel stays mounted when another node is chosen). */
type Turn = { readonly step: string } & ({ readonly row: StudioDatasetRowPreview } | { readonly problem: string });

export function AddToDataset({ entryId, runId, nodeId, superstep }: AddToDatasetProps): ReactElement {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(() => lastName() ?? defaultName(entryId));
  // What was added, for the step it was added from (the panel stays mounted when another node is chosen).
  const step = `${runId}:${nodeId}:${superstep}`;
  const [added, setAdded] = useState<{ readonly step: string; readonly text: string } | undefined>();
  const [busy, setBusy] = useState(false);
  const [turn, setTurn] = useState<Turn | undefined>();
  // What the editor holds, for the step it was opened on.
  const [draft, setDraft] = useState<{ readonly step: string; readonly text: TestRowText } | undefined>();
  const { connection, epoch, gate } = useConnection();
  // Read again on Try again, and when the connection comes back (a new epoch).
  const [attempt, setAttempt] = useState(0);
  const ready = gate.kind === "ready";
  const list = useDatasetList();
  const write = useDatasetWrite("datasets:update");
  const refused = useDatasetRefusal("datasets:update");
  useEffect(() => {
    if (!open || !ready) return;
    let live = true;
    connection.call((api) => api.previewDatasetRow(runId, { nodeId, superstep })).then(
      // A read again after a reconnect never replaces what the person has typed.
      (row) => { if (live) { setTurn({ step, row }); setDraft((current) => current?.step === step ? current : { step, text: testRowText(row) }); } },
      (error: unknown) => { if (live) setTurn({ step, problem: error instanceof Error ? error.message : String(error) }); }
    );
    return () => { live = false; };
    // `step` names the run, node and superstep read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connection, epoch, ready, attempt, open, step]);
  const id = `dataset-name-${nodeId}`;
  const valid = STUDIO_DATASET_NAME_PATTERN.test(name);
  const shown = turn?.step === step ? turn : undefined;
  const preview = shown !== undefined && "row" in shown ? shown.row : undefined;
  const text = draft?.step === step ? draft.text : undefined;
  const read = preview === undefined || text === undefined ? undefined : readTestRow(text);
  const value = read !== undefined && "value" in read ? read.value : undefined;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!valid || busy || preview === undefined || value === undefined) return;
    const ref = { runId, nodeId, superstep };
    // Kept as shown: the step alone, so the server keeps its turn exactly; edited: the edit, still kept from the step.
    const request: StudioDatasetRowRequest = sameJson(value.input, preview.input) && sameJson(value.output, preview.output)
      ? { step: ref } : { step: ref, edited: { input: value.input, output: value.output } };
    setBusy(true);
    void write.run((api) => api.addDatasetRow(name, request)).then((result) => {
      setBusy(false);
      if (result === undefined) return;
      remember(name);
      setAdded({ step, text: `Kept in ${result.dataset} · ${result.rows} ${result.rows === 1 ? "test" : "tests"}` });
      setOpen(false);
    });
  };
  if (!open) {
    return (
      <div className="dataset-add" data-testid="dataset-add">
        <button type="button" className="button" data-variant="secondary" data-testid="dataset-add-open" {...refusedProps(refused)}
          onClick={() => { setAdded(undefined); setTurn(undefined); setDraft(undefined); setOpen(true); }}>
          Keep as a test
        </button>
        <RefusedNote reason={refused} className="refused-line" />
        {added?.step === step && <span className="quiet" role="status" data-testid="dataset-added">{added.text}</span>}
      </div>
    );
  }
  const names = list.state === "ready" ? agentDatasets(list.value.datasets, entryId).map((item) => item.name) : [];
  return (
    <form className="dataset-add dataset-add-form" data-testid="dataset-add-form" onSubmit={submit}>
      <label className="dataset-add-label" htmlFor={id}>Keep in</label>
      <input id={id} className="filter dataset-name" data-testid="dataset-name" value={name} list={`${id}-names`} autoFocus
        aria-invalid={!valid} onChange={(event) => setName(event.target.value.trim())} />
      <datalist id={`${id}-names`}>{names.map((item) => <option key={item} value={item} />)}</datalist>
      {busy
        ? <span className="quiet" role="status">Keeping…</span>
        : valid && value !== undefined && <button type="submit" className="button" data-variant="secondary" data-testid="dataset-add-save">Keep</button>}
      <button type="button" className="link-button" onClick={() => setOpen(false)}>Cancel</button>
      {!valid && <p className="form-problem dataset-add-note">Letters, digits, _ and - only (it is the file name).</p>}
      {shown === undefined && <p className="quiet dataset-add-note" role="status" data-testid="dataset-add-reading">Reading the turn…</p>}
      {shown !== undefined && "problem" in shown && (
        <p className="form-problem dataset-add-note" role="alert">
          <span data-testid="dataset-add-turn-problem">{shown.problem}</span>{" "}
          <button type="button" className="link-button" data-testid="dataset-add-retry"
            onClick={() => { setTurn(undefined); setAttempt((count) => count + 1); }}>Try again</button>
        </p>
      )}
      {preview !== undefined && text !== undefined && (
        <div className="dataset-add-note dataset-add-editor">
          <TestRowEditor key={step} initial={text} focus={false} change={(update) => setDraft((current) => current?.step === step ? { step, text: update(current.text) } : current)} />
          {read !== undefined && "problem" in read && <p className="form-problem" role="alert" data-testid="dataset-add-json-problem">{read.problem}</p>}
        </div>
      )}
      {write.problem !== undefined && <p className="form-problem dataset-add-note" role="alert" data-testid="dataset-add-problem">{write.problem}</p>}
    </form>
  );
}

const defaultName = (entryId: string) => (STUDIO_DATASET_NAME_PATTERN.test(entryId) ? entryId : "dataset");

function lastName(): string | undefined {
  try { return window.localStorage.getItem(LAST_KEY) ?? undefined; } catch { return undefined; }
}

function remember(name: string): void {
  try { window.localStorage.setItem(LAST_KEY, name); } catch { /* a per-viewer convenience; fine without */ }
}
