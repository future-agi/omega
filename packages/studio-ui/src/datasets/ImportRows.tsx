// Import rows into a set of tests: one concern. Paste JSON Lines (one test per line) or CSV (a header row; input and
// reference cells are JSON), or choose a file; it is sent as it is, all or nothing. When the server refuses it, every bad
// line is listed with its number and why (never what it held), and the text stays so it can be fixed and sent again.

import { useRef, useState, type FormEvent, type ReactElement } from "react";
import { StudioClientError, STUDIO_DATASET_BULK_ROW_LIMIT, type StudioDatasetBulkError, type StudioDatasetBulkFormat } from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";
import { datasetsChanged, datasetWriteWords, refusedProps, useDatasetRefusal } from "./useDatasets.js";
import { RefusedNote } from "../connection/RefusedNote.js";

/** The refused lines a 422 lists, when it lists any. */
function linesOf(error: unknown): { readonly lines: readonly StudioDatasetBulkError[]; readonly total: number } | undefined {
  if (!(error instanceof StudioClientError) || error.code !== "invalid_rows") return undefined;
  const details = error.details as { errors?: unknown; total?: unknown } | undefined;
  if (!Array.isArray(details?.errors)) return undefined;
  const lines = details.errors.filter((item): item is StudioDatasetBulkError =>
    typeof item === "object" && item !== null && typeof (item as StudioDatasetBulkError).line === "number" && typeof (item as StudioDatasetBulkError).reason === "string");
  return { lines, total: typeof details.total === "number" ? details.total : lines.length };
}

export function ImportRows({ name }: { readonly name: string }): ReactElement {
  const { connection } = useConnection();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [format, setFormat] = useState<StudioDatasetBulkFormat>("jsonl");
  const [problem, setProblem] = useState<string | undefined>();
  const [refused, setRefused] = useState<ReturnType<typeof linesOf>>();
  const [done, setDone] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const roleRefused = useDatasetRefusal("datasets:update");
  const id = `dataset-import-${name}`;
  const choose = (file: { readonly name: string; text(): Promise<string> } | undefined) => {
    if (file === undefined) return;
    void file.text().then((content) => {
      setText(content);
      setFormat(/\.csv$/i.test(file.name) ? "csv" : "jsonl");
      setProblem(undefined); setRefused(undefined); setDone(undefined);
    }, () => setProblem("That file could not be read."));
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (pending.current) return;
    setProblem(undefined); setRefused(undefined); setDone(undefined);
    if (text.trim() === "") { setProblem("Paste the rows or choose a file first."); return; }
    pending.current = true;
    setBusy(true);
    try {
      const result = await connection.call((api) => api.addDatasetRows(name, text, format));
      setText("");
      setDone(`Added ${result.added.length} ${result.added.length === 1 ? "test" : "tests"}.`);
      datasetsChanged();
    } catch (error) {
      const lines = linesOf(error);
      if (lines === undefined) setProblem(datasetWriteWords(error, "datasets:update", connection.info));
      else setRefused(lines);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  if (!open) {
    return (
      <div className="dataset-import">
        <button type="button" className="link-button" data-testid="dataset-import-open" {...refusedProps(roleRefused)} onClick={() => setOpen(true)}>Import rows</button>
        <RefusedNote reason={roleRefused} className="refused-line" />
        {done !== undefined && <p className="quiet" role="status" data-testid="dataset-import-done">{done}</p>}
      </div>
    );
  }
  return (
    <form className="experiment-form" aria-label="Import rows" data-testid="dataset-import-form" onSubmit={(event) => { void submit(event); }}>
      <h4 className="section-title">Import rows</h4>
      <p className="quiet">{`Paste JSON Lines (one test per line: input, output, split) or CSV (a header row; input and reference cells are JSON). 1 to ${STUDIO_DATASET_BULK_ROW_LIMIT} rows; if any line is wrong, none are added.`}</p>
      <label className="preset-field" htmlFor={`${id}-format`}>
        <span>Format</span>
        <select id={`${id}-format`} className="preset-select" data-testid="dataset-import-format" value={format} disabled={busy}
          onChange={(event) => setFormat(event.target.value === "csv" ? "csv" : "jsonl")}>
          <option value="jsonl">JSON Lines</option>
          <option value="csv">CSV</option>
        </select>
      </label>
      <label className="field-label" htmlFor={`${id}-text`}>Rows</label>
      <textarea id={`${id}-text`} className="json-field" rows={6} spellCheck={false} data-testid="dataset-import-text" value={text} disabled={busy}
        onChange={(event) => { setText(event.target.value); setDone(undefined); }} />
      <label className="field-label" htmlFor={`${id}-file`}>Or choose a file</label>
      <input id={`${id}-file`} type="file" accept=".jsonl,.ndjson,.csv,text/csv,application/x-ndjson" data-testid="dataset-import-file" disabled={busy}
        onChange={(event) => choose(event.target.files?.[0])} />
      <div className="sheet-actions">
        <button type="submit" className="button" data-variant="secondary" data-testid="dataset-import-save" disabled={busy}>{busy ? "Importing…" : "Import"}</button>
        <button type="button" className="link-button" data-testid="dataset-import-close" onClick={() => setOpen(false)}>Close</button>
      </div>
      {problem !== undefined && <p className="form-problem" role="alert" data-testid="dataset-import-problem">{problem}</p>}
      {refused !== undefined && (
        <div className="form-problem" role="alert" data-testid="dataset-import-errors">
          <p>{`Nothing was added. ${refused.total} ${refused.total === 1 ? "line needs" : "lines need"} fixing:`}</p>
          <ul>
            {refused.lines.map((item, index) => <li key={`${item.line}:${index}`} data-testid="dataset-import-error">{`Line ${item.line}: ${item.reason}`}</li>)}
          </ul>
          {refused.total > refused.lines.length && <p className="quiet">{`And ${refused.total - refused.lines.length} more.`}</p>}
        </div>
      )}
      {done !== undefined && <p className="quiet" role="status" data-testid="dataset-import-done">{done}</p>}
    </form>
  );
}
