// One set of tests in the sheet: its file, its tests (what each gives the agent, the answer it was kept with and the
// step it was kept from, in words: never an id or a runtime record, calm rules 9 and 12; Edit opens its input and
// reference output in the JSON editor, and Save, shown once the JSON reads and differs, writes only what changed; Remove
// takes one out), the
// form that runs them, and this agent's earlier test runs on them, newest first, each with when it started and how far it is
// (read again while one runs). Choosing a test run shows its results, and Compare with another one of them once it has ended.

import { useState, type ReactElement } from "react";
import {
  STUDIO_DATASET_SPLIT_PATTERN, type StudioDataset, type StudioDatasetRow, type StudioDatasetRowUpdate,
  type StudioDatasetVersion, type StudioDatasetVersionList, type StudioExperimentSummary, type StudioGraphDocument
} from "@omega/studio-protocol/client";
import { useLoad } from "../app/hooks.js";
import { ExperimentForm } from "../experiments/ExperimentForm.js";
import { importChunk, lazyChunk } from "../app/lazy-chunk.js";
import type { ExperimentShownProps } from "../experiments/ExperimentShown.js";
import { startedWords } from "../experiments/started-words.js";
import { testRunProgress } from "../experiments/stopped.js";
import { TestRunShell } from "./test-run-shell.js";
import { keptFromWords, SPLIT_PROBLEM, testAnswerWords, testInputWords } from "./test-words.js";
import { AddDatasetExample } from "./AddDatasetExample.js";
import { ImportRows } from "./ImportRows.js";
import { RefusedNote } from "../connection/RefusedNote.js";
import { readTestRow, sameJson, testRowText, TestRowEditor, type TestRowText } from "./TestRowEditor.js";
import { refusedProps, useDatasetRefusal, useDatasetsVersion, useDatasetWrite, useExperiment, useExperimentList, type DatasetWrite } from "./useDatasets.js";

// A chosen test run's results and Compare are a separate chunk (experiments/ExperimentShown.tsx).
const ExperimentShown = lazyChunk<ExperimentShownProps>((retry) => importChunk(retry, "experimentshown", () => import("../experiments/ExperimentShown.js")).then((module) => module.ExperimentShown), {
  label: "Test run", whenShown: true, Shell: TestRunShell
});

export interface DatasetViewProps {
  readonly entryId: string;
  readonly graph?: StudioGraphDocument | undefined;
  readonly name: string;
  /** The experiment to show first (the run bar's). */
  readonly experimentId: string | undefined;
  readonly chooseExperiment: (experimentId: string | undefined) => void;
  readonly openRun: (href: string) => void;
  /** Nobody can tell which agent these tests are for: they run only after `claim`, which says that they are for this one. */
  readonly unclaimed?: { readonly agent: string; readonly claim: () => void } | undefined;
  /** Read and compare only: no run form and no Remove (an agent that cannot run here). */
  readonly readOnly?: boolean;
  /** The whole set was deleted (the sheet closes this view and says so). */
  readonly onDeleted?: (name: string) => void;
}

export function DatasetView({ entryId, graph, name, experimentId, chooseExperiment, openRun, unclaimed, readOnly = false, onDeleted }: DatasetViewProps): ReactElement {
  const version = useDatasetsVersion();
  const [selectedVersion, setSelectedVersion] = useState<number | undefined>();
  const dataset = useLoad(`dataset:${name}:${version}`, (api) => api.dataset(name));
  const versions = useLoad<StudioDatasetVersionList>(`dataset-versions:${name}:${version}`, (api) =>
    typeof api.datasetVersions === "function"
      ? api.datasetVersions(name)
      : Promise.resolve({ protocol: "studio-datasets/1" as const, dataset: name, currentVersion: 0, versions: [] })
  );
  const asOf = useLoad<StudioDatasetVersion | null>(`dataset-version:${name}:${selectedVersion ?? "latest"}:${version}`, (api) =>
    selectedVersion === undefined || typeof api.datasetVersion !== "function" ? Promise.resolve(null) : api.datasetVersion(name, selectedVersion)
  );
  const experiments = useExperimentList(name, entryId);
  const shown = useExperiment(experimentId);
  if (dataset.state === "loading") return <p className="muted">Loading…</p>;
  if (dataset.state === "failed") return <p className="problem" role="alert" data-testid="dataset-problem">{dataset.message}</p>;
  const versionList = versions.state === "ready" ? versions.value.versions : [];
  const currentVersion = versions.state === "ready" ? versions.value.currentVersion : 0;
  const viewingSnapshot = selectedVersion !== undefined && asOf.state === "ready" && asOf.value !== null ? asOf.value : undefined;
  const viewingHistorical = selectedVersion !== undefined && selectedVersion !== currentVersion;
  const activeDataset: StudioDataset = viewingSnapshot === undefined ? dataset.value : { ...dataset.value, rows: viewingSnapshot.rows };
  const rows = activeDataset.rows;
  const list = experiments ?? [];
  // Tests that ran with this agent before are known to be for it.
  const asks = unclaimed !== undefined && list.length === 0 ? unclaimed : undefined;
  return (
    <section className="dataset-view" data-testid="dataset-view" data-dataset={name}>
      <h3 className="section-title">{name}</h3>
      <p className="quiet dataset-file" title={dataset.value.location ?? undefined} data-testid="dataset-file">
        {dataset.value.location === null ? "Kept in memory while omega dev runs" : projectPath(dataset.value.location)}
      </p>
      {shown !== undefined && shown.dataset === name
        ? (
          <>
            <button type="button" className="link-button" data-testid="experiment-back" onClick={() => chooseExperiment(undefined)}>All test runs</button>
            <ExperimentShown experiment={shown} others={list} rows={dataset.value.rows} openRun={openRun} graph={graph} />
          </>
        )
        : (
          <>
            {rows.length > 0 && !readOnly && asks !== undefined && experiments !== undefined && (
              <p className="sheet-text" data-testid="dataset-unclaimed">
                Nobody can tell which agent these tests are for: none was kept from an agent&apos;s answer.{" "}
                <button type="button" className="link-button" data-testid="dataset-claim" onClick={asks.claim}>Use them for {asks.agent}</button>
              </p>
            )}
            {versionList.length > 0 && (
              <div className="dataset-version-bar" data-testid="dataset-version-bar">
                <label className="dataset-version-choice">
                  <span className="quiet">Version</span>
                  <select className="preset-select" data-testid="dataset-version-select" value={selectedVersion === undefined ? "" : String(selectedVersion)}
                    onChange={(event) => setSelectedVersion(event.target.value === "" ? undefined : Number(event.target.value))}>
                    <option value="">{`Latest (v${currentVersion})`}</option>
                    {[...versionList].reverse().map((item) => (
                      <option key={item.version} value={String(item.version)}>
                        {`${item.label} · ${item.rows} ${item.rows === 1 ? "test" : "tests"} · ${item.operation}`}
                      </option>
                    ))}
                  </select>
                </label>
                {viewingHistorical && (
                  <span className="quiet dataset-version-banner" data-testid="dataset-version-banner">
                    {`Viewing v${selectedVersion} (read-only snapshot)`}
                    {" "}
                    <button type="button" className="link-button" data-testid="dataset-version-latest" onClick={() => setSelectedVersion(undefined)}>Return to latest</button>
                  </span>
                )}
              </div>
            )}
            {selectedVersion !== undefined && asOf.state === "loading" && <p className="muted">Loading snapshot…</p>}
            {selectedVersion !== undefined && asOf.state === "failed" && <p className="problem" role="alert" data-testid="dataset-version-problem">{asOf.message}</p>}
            <DatasetRows dataset={activeDataset} graph={graph} readOnly={readOnly || viewingHistorical} />
            {!readOnly && !viewingHistorical && <AddDatasetExample key={`add:${name}`} name={name} />}
            {!readOnly && !viewingHistorical && <ImportRows key={`import:${name}`} name={name} />}
            {rows.length > 0 && !readOnly && asks === undefined && <ExperimentForm entryId={entryId} graph={graph} dataset={name}
              {...(selectedVersion === undefined ? {} : { datasetVersion: selectedVersion })} rows={rows.length}
              references={rows.filter((row) => row.output !== null).length}
              splits={[...new Set(rows.flatMap((row) => (row.split === undefined ? [] : [row.split])))].sort()} onStarted={chooseExperiment} />}
            {list.length > 0 && <ExperimentList experiments={list} choose={chooseExperiment} />}
            {!readOnly && !viewingHistorical && <DeleteDataset key={`delete:${name}`} name={name} tests={dataset.value.rows.length} deleted={onDeleted} />}
          </>
        )}
    </section>
  );
}

function DatasetRows({ dataset, graph, readOnly }: { readonly dataset: StudioDataset; readonly graph: StudioGraphDocument | undefined; readonly readOnly: boolean }): ReactElement {
  const write = useDatasetWrite("datasets:update");
  const refused = useDatasetRefusal("datasets:update");
  const [confirming, setConfirming] = useState<string | undefined>();
  const [editing, setEditing] = useState<string | undefined>();
  if (dataset.rows.length === 0) return <p className="muted">No tests here yet.{!readOnly && " Add an example below, or open a step of a turn and choose Keep as a test."}</p>;
  // Refused, every test's Edit and Remove are off with the reason as their title; the reason is said once, above the tests, and
  // describes each of them (not repeated on every row).
  const reasonId = "dataset-rows-refused";
  const rowRefused = refused === null ? {} : { ...refusedProps(refused), "aria-describedby": reasonId };
  return (
    <>
      {!readOnly && <RefusedNote reason={refused} id={reasonId} className="refused-line" />}
      <ol className="dataset-rows" aria-label="Tests" data-testid="dataset-rows">
        {dataset.rows.map((row) => (
          <li key={row.id} className="dataset-row" data-testid="dataset-row" data-row-id={row.id}>
            <span className="dataset-row-cell" data-testid="dataset-row-input"><span className="quiet">Sends</span> {testInputWords(row.input)}</span>
            <span className="dataset-row-cell" data-testid="dataset-row-output"><span className="quiet">Answered</span> {testAnswerWords(row.output)}</span>
            <span className="quiet dataset-row-source" data-testid="dataset-row-source">{keptFromWords(row.source, graph)}</span>
            {row.split !== undefined && <span className="quiet dataset-row-split" data-testid="dataset-row-split-label">{`Split ${row.split}`}</span>}
            {readOnly || editing === row.id ? null : confirming === row.id
              ? (
                <span className="dataset-row-confirm">
                  <button type="button" className="link-button" data-testid="dataset-row-remove-yes"
                    onClick={() => { setConfirming(undefined); void write.run((api) => api.deleteDatasetRow(dataset.name, row.id)); }}>Remove</button>
                  <button type="button" className="link-button" onClick={() => setConfirming(undefined)}>Keep</button>
                </span>
              )
              : (
                <span className="dataset-row-confirm">
                  <button type="button" className="link-button" data-testid="dataset-row-edit" {...rowRefused} onClick={() => { setConfirming(undefined); setEditing(row.id); }}>Edit</button>
                  <button type="button" className="link-button" data-testid="dataset-row-remove" {...rowRefused} onClick={() => setConfirming(row.id)}>Remove</button>
                </span>
              )}
            {!readOnly && editing === row.id && <RowEditor key={row.id} dataset={dataset.name} row={row} write={write}
              close={() => setEditing((current) => (current === row.id ? undefined : current))} />}
          </li>
        ))}
      </ol>
      {write.problem !== undefined && <p className="form-problem" role="alert">{write.problem}</p>}
    </>
  );
}

/** A quiet "Delete this test set": asks first, then deletes the file and its tests through the same write helper as Remove. */
function DeleteDataset({ name, tests, deleted }: {
  readonly name: string; readonly tests: number; readonly deleted: ((name: string) => void) | undefined;
}): ReactElement {
  const write = useDatasetWrite("datasets:delete");
  const refused = useDatasetRefusal("datasets:delete");
  const [confirming, setConfirming] = useState(false);
  const remove = () => {
    setConfirming(false);
    // The sheet is told before the write moves the counter, so the deleted set is never read again.
    void write.run(async (api) => { const result = await api.deleteDataset(name); deleted?.(name); return result; });
  };
  return (
    <div className="dataset-delete">
      {confirming
        ? (
          <span className="dataset-row-confirm">
            <span data-testid="dataset-delete-confirm">Delete {name} and its {tests} {tests === 1 ? "test" : "tests"}?</span>
            <button type="button" className="link-button" data-testid="dataset-delete-yes" onClick={remove}>Delete</button>
            <button type="button" className="link-button" data-testid="dataset-delete-keep" onClick={() => setConfirming(false)}>Keep</button>
          </span>
        )
        : <><button type="button" className="link-button" data-testid="dataset-delete" {...refusedProps(refused)} onClick={() => setConfirming(true)}>Delete this test set</button>
          <RefusedNote reason={refused} className="refused-line" /></>}
      {write.problem !== undefined && <p className="form-problem" role="alert">{write.problem}</p>}
    </div>
  );
}

/** A kept test in the JSON editor: Save (once the JSON reads and differs from the test) writes only what changed. */
function RowEditor({ dataset, row, write, close }: {
  readonly dataset: string; readonly row: StudioDatasetRow; readonly write: DatasetWrite; readonly close: () => void;
}): ReactElement {
  const [initial] = useState(() => testRowText(row));
  const [text, setText] = useState<TestRowText>(initial);
  const [busy, setBusy] = useState(false);
  const [split, setSplit] = useState(row.split ?? "");
  const read = readTestRow(text);
  const named = split.trim();
  const splitProblem = named !== "" && !STUDIO_DATASET_SPLIT_PATTERN.test(named);
  const update: StudioDatasetRowUpdate | undefined = "value" in read && !splitProblem ? {
    ...(sameJson(read.value.input, row.input) ? {} : { input: read.value.input }),
    ...(sameJson(read.value.output, row.output) ? {} : { output: read.value.output }),
    ...(named === (row.split ?? "") ? {} : { split: named === "" ? null : named })
  } : undefined;
  const changed = update !== undefined && Object.keys(update).length > 0;
  const save = () => {
    if (!changed || busy) return;
    setBusy(true);
    void write.run((api) => api.updateDatasetRow(dataset, row.id, update)).then((result) => {
      setBusy(false);
      if (result !== undefined) close();
    });
  };
  return (
    <div className="dataset-row-editor" data-testid="dataset-row-editor">
      <TestRowEditor initial={initial} change={setText} />
      <label className="field-label">
        <span>Split (optional)</span>
        <input className="filter" spellCheck={false} data-testid="dataset-row-split" value={split} onChange={(event) => setSplit(event.target.value)} />
      </label>
      {splitProblem && <p className="form-problem" role="alert" data-testid="dataset-row-split-problem">{SPLIT_PROBLEM}</p>}
      {"problem" in read && <p className="form-problem" role="alert">{read.problem}</p>}
      <span className="dataset-row-confirm">
        {busy
          ? <span className="quiet" role="status">Saving…</span>
          : changed && <button type="button" className="button" data-variant="secondary" data-testid="dataset-row-save" onClick={save}>Save</button>}
        {!busy && <button type="button" className="link-button" data-testid="dataset-row-edit-cancel" onClick={close}>Cancel</button>}
      </span>
    </div>
  );
}

function ExperimentList({ experiments, choose }: {
  readonly experiments: readonly StudioExperimentSummary[]; readonly choose: (id: string) => void;
}): ReactElement {
  return (
    <section className="experiment-list">
      <h4 className="section-title">Earlier test runs</h4>
      <ul className="experiment-list-items">
        {experiments.map((experiment) => (
          <li key={experiment.id}>
            <button type="button" className="preset-row" data-testid="experiment-row" data-experiment-id={experiment.id} onClick={() => choose(experiment.id)}>
              <span className="preset-row-name">{experiment.name}</span>
              <span className="quiet preset-row-detail">
                <time dateTime={experiment.createdAt} title={experiment.createdAt} data-testid="experiment-row-started">{startedWords(experiment, experiments)}</time>{" · "}
                {experiment.datasetVersion === undefined ? "" : `v${experiment.datasetVersion} · `}
                {testRunProgress(experiment)}{experiment.score === null ? "" : ` · mean ${experiment.score.toFixed(2)}`}
                {experiment.status === "running" ? " · running" : experiment.status === "interrupted" ? " · interrupted" : experiment.status === "cancelled" ? " · stopped" : ""}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The file as the project names it (`.omega/studio/datasets/<name>.jsonl`); the whole path is its title. */
function projectPath(location: string): string {
  const at = location.lastIndexOf("/.omega/");
  return at < 0 ? location : location.slice(at + 1);
}

