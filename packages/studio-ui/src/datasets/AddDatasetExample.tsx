import { useRef, useState, type FormEvent, type ReactElement } from "react";
import { STUDIO_DATASET_SPLIT_PATTERN, type StudioDatasetRowRequest } from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";
import { parseTestJson } from "./TestRowEditor.js";
import { SPLIT_PROBLEM } from "./test-words.js";
import { datasetsChanged, datasetWriteWords, refusedProps, useDatasetRefusal } from "./useDatasets.js";
import { RefusedNote } from "../connection/RefusedNote.js";

const parseJson = parseTestJson;

export function AddDatasetExample({ name }: { readonly name: string }): ReactElement {
  const { connection } = useConnection();
  const [input, setInput] = useState("");
  const [output, setOutput] = useState("");
  const [split, setSplit] = useState("");
  const [problem, setProblem] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const refused = useDatasetRefusal("datasets:update");
  const pending = useRef(false);
  const id = `dataset-example-${name}`;
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (pending.current || refused !== null) return;
    setProblem(undefined);
    if (input.trim() === "") { setProblem("Input is required. Enter valid JSON."); return; }
    let request: StudioDatasetRowRequest;
    try { request = { input: parseJson(input) }; }
    catch { setProblem("Input must be valid JSON with finite numbers."); return; }
    if (output.trim() !== "") {
      try { request = { ...request, output: parseJson(output) }; }
      catch { setProblem("Reference output must be valid JSON with finite numbers, or leave it blank."); return; }
    }
    const named = split.trim();
    if (named !== "") {
      if (!STUDIO_DATASET_SPLIT_PATTERN.test(named)) { setProblem(SPLIT_PROBLEM); return; }
      request = { ...request, split: named };
    }
    pending.current = true;
    setBusy(true);
    try {
      await connection.call((api) => api.addDatasetRow(name, request));
      setInput(""); setOutput(""); setSplit("");
      datasetsChanged();
    } catch (error) {
      setProblem(datasetWriteWords(error, "datasets:update", connection.info));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  return (
    <form className="experiment-form" aria-label="Add example" data-testid="dataset-example-form" onSubmit={(event) => { void submit(event); }}
      onKeyDown={(event) => {
        if ((event.ctrlKey || event.metaKey) && (event.key === "Enter" || event.key === ".")) {
          event.preventDefault(); event.stopPropagation();
        }
      }}>
      <h4 className="section-title">Add example</h4>
      <label className="field-label" htmlFor={`${id}-input`}>Input (JSON)</label>
      <textarea id={`${id}-input`} className="json-field" rows={3} spellCheck={false} aria-required="true"
        data-testid="dataset-example-input" value={input} disabled={busy || refused !== null} onChange={(event) => setInput(event.target.value)} />
      <label className="field-label" htmlFor={`${id}-output`}>Reference output (JSON, optional)</label>
      <textarea id={`${id}-output`} className="json-field" rows={3} spellCheck={false}
        data-testid="dataset-example-output" value={output} disabled={busy || refused !== null} onChange={(event) => setOutput(event.target.value)} />
      <label className="field-label" htmlFor={`${id}-split`}>Split (optional)</label>
      <input id={`${id}-split`} className="filter" spellCheck={false} data-testid="dataset-example-split" value={split} disabled={busy || refused !== null}
        onChange={(event) => setSplit(event.target.value)} />
      <p className="quiet">Save an example without running it. A reference output is kept for comparison, and the check “Answer matches the reference output” scores against it.</p>
      <button type="submit" className="button" data-variant="secondary" data-testid="dataset-example-save" disabled={busy} {...refusedProps(refused)}>
        {busy ? "Adding…" : "Add example"}
      </button>
      <RefusedNote reason={refused} className="refused-line" />
      {problem !== undefined && <p className="form-problem" role="alert">{problem}</p>}
    </form>
  );
}
