// One test run in the sheet: how far it is ("2 of 3"), its mean score once a test is scored, and one line per test:
// what it sent (in words), its score and verdict, what each check said (check-words.ts: the page's words, never core's
// "Workflow status was …"), and a link to the turn it became (which opens that turn in the workspace). It is read
// again while it runs. A test whose turn waits for a person says so ("Waiting for you"), never a score, until someone
// answers it and it ends; the line above says how many do, and once only those are left the test run itself waits. Each test shows the turn's answer beside its reference output (the read-only value view),
// once there is either; a test a reference check could not score says "Not scored: no reference output". A run that
// repeated each test shows a test's repetitions together, each with its score, under the mean of them.

import type { ReactElement, ReactNode } from "react";
import {
  studioExperimentRowGroups, type StudioExperiment, type StudioExperimentEvaluator, type StudioExperimentResult, type StudioExperimentStatus, type StudioGraphDocument
} from "@omega/studio-protocol/client";
import { testInputWords } from "../datasets/test-words.js";
import { checkWords } from "./check-words.js";
import { startedWords } from "./started-words.js";
import { stoppedWords, testRunProgress } from "./stopped.js";
import { routeHash } from "../router/routes.js";
import { NODE_STATUS_LOOK, type StatusLook } from "../run/status.js";
import { StatusMark } from "../run/StatusMark.js";
import { ValueView } from "../state/ValueView.js";
import type { StudioDatasetRow } from "@omega/studio-protocol/client";
import { passMarkWords } from "./pass-mark.js";

export interface ExperimentResultsProps {
  readonly experiment: StudioExperiment;
  /** The dataset's rows now, to show each result's input (a row removed since shows its id). */
  readonly rows: readonly StudioDatasetRow[];
  readonly openRun: (href: string) => void;
  /** The agent's map: a check names steps by their names. */
  readonly graph?: StudioGraphDocument | undefined;
  /** What can be done with the test run, under how far it is. */
  readonly actions?: ReactNode;
}

const PASSED: StatusLook = { word: "Passed", icon: "check", tone: "success" };
const FAILED: StatusLook = { word: "Failed", icon: "cross", tone: "error" };
const STATUS_WORD: Readonly<Record<StudioExperimentStatus, string>> = { running: "Running", completed: "Done", interrupted: "Interrupted", cancelled: "Stopped" };

export function ExperimentResults({ experiment, rows, openRun, graph, actions }: ExperimentResultsProps): ReactElement {
  const preset = experiment.preset === null ? "As written" : `${experiment.preset.name} v${experiment.preset.version}`;
  const repetitions = experiment.repetitions ?? 1, passMark = passMarkWords(experiment, experiment.evaluators.length);
  const waiting = experiment.status === "running" ? experiment.results.filter((result) => result.status === "waiting").length : 0;
  const onlyWaiting = waiting > 0 && waiting + experiment.done === experiment.total;
  const line = (result: StudioExperimentResult, label?: string) => (
    <ResultLine key={result.index} result={result} entryId={experiment.entryId} row={rows.find((row) => row.id === result.rowId)} openRun={openRun}
      evaluators={experiment.evaluators} graph={graph} {...(label === undefined ? {} : { label })} />
  );
  return (
    <section className="experiment" data-testid="experiment" data-experiment-id={experiment.id} data-status={experiment.status}>
      <h4 className="section-title">{experiment.name}</h4>
      <p className="experiment-line" role="status">
        <span data-testid="experiment-status">{onlyWaiting ? "Waiting for you" : STATUS_WORD[experiment.status]}</span>
        <span className="experiment-progress" data-testid="experiment-done">{testRunProgress(experiment)}</span>
        {waiting > 0 && <span data-testid="experiment-waiting">{`${waiting} ${waiting === 1 ? "waits" : "wait"} for you`}</span>}
        <time className="quiet" dateTime={experiment.createdAt} title={experiment.createdAt} data-testid="experiment-started">{startedWords(experiment, [])}</time>
        {experiment.datasetVersion !== undefined && <span className="quiet" data-testid="experiment-dataset-version">{`Dataset v${experiment.datasetVersion}`}</span>}
        <span className="quiet">{preset}</span>
        {repetitions > 1 && <span className="quiet" data-testid="experiment-repetitions-note">{`${repetitions} repetitions each`}</span>}
        {(experiment.concurrency ?? 1) > 1 && <span className="quiet">{`${experiment.concurrency} at a time`}</span>}
        {passMark !== undefined && <span className="quiet" data-testid="experiment-pass-mark-note">{passMark}</span>}
        {experiment.split !== undefined && <span className="quiet">{`Split ${experiment.split}`}</span>}
        {experiment.score !== null && <span data-testid="experiment-score">Mean score {experiment.score.toFixed(2)} · {experiment.passed} passed</span>}
      </p>
      {actions}
      {experiment.problem !== null && experiment.status !== "cancelled" && <p className="quiet">{experiment.problem}</p>}
      <ol className="experiment-results" aria-label="Results">
        {repetitions > 1
          ? (experiment.rows ?? studioExperimentRowGroups(experiment.results)).map((group) => {
            const row = rows.find((item) => item.id === group.rowId);
            return (
              <li key={group.rowId} className="experiment-row-group" data-testid="experiment-row-group" data-row-id={group.rowId}>
                <span className="experiment-result-input">{row === undefined ? "A test removed since" : testInputWords(row.input)}</span>
                <span className="experiment-result-score" data-testid="experiment-row-mean">{group.mean === null ? "Not scored" : `Mean ${group.mean.toFixed(2)} · ${group.passed} of ${group.scores.length} passed`}</span>
                <ol className="experiment-results" aria-label="Repetitions">
                  {experiment.results.filter((result) => result.rowId === group.rowId).map((result) => line(result, `Repetition ${result.repetition ?? 1}`))}
                </ol>
              </li>
            );
          })
          : experiment.results.map((result) => line(result))}
      </ol>
    </section>
  );
}

function ResultLine({ result, entryId, row, openRun, evaluators, graph, label }: {
  /** Which repetition this is, when the test ran more than once. */
  readonly label?: string;
  readonly result: StudioExperimentResult; readonly entryId: string; readonly row: StudioDatasetRow | undefined; readonly openRun: (href: string) => void;
  readonly evaluators: readonly StudioExperimentEvaluator[]; readonly graph: StudioGraphDocument | undefined;
}): ReactElement {
  const href = result.runId === null ? undefined : routeHash({ kind: "entry", entryId, runId: result.runId, xray: 0 });
  return (
    <li className="experiment-result" data-testid="experiment-result" data-row-id={result.rowId} data-run-id={result.runId ?? ""} data-status={result.status}
      data-score={result.score ?? ""}>
      <span className="experiment-result-index">{label === undefined ? result.index + 1 : ""}</span>
      <span className="experiment-result-input">{label ?? (row === undefined ? "A test removed since" : testInputWords(row.input))}</span>
      <span className="experiment-result-score">{verdict(result)}</span>
      {href !== undefined && (
        <a className="experiment-run-link" href={href} data-testid="experiment-run-link" onClick={(event) => { event.preventDefault(); openRun(href); }}>
          Open this turn
        </a>
      )}
      {result.judges.length > 0 && (
        <ul className="experiment-judge-reasons">
          {result.judges.map((judge, index) => (
            <li key={judge.id} className="quiet" data-testid="experiment-judge-reason">
              <StatusMark look={judge.passed ? PASSED : FAILED} compact /> {checkWords(judge, evaluators[index], graph)}
            </li>
          ))}
        </ul>
      )}
      {(Object.hasOwn(result, "output") || Object.hasOwn(result, "reference")) && <ResultValues result={result} />}
      {result.error !== null && !Object.hasOwn(result, "notScored") && (
        <p className={`${stoppedWords(result) === undefined ? "problem" : "quiet"} experiment-result-error`}>{stoppedWords(result) ?? result.error}</p>
      )}
    </li>
  );
}

/** The turn's answer and the test's reference output, side by side. */
function ResultValues({ result }: { readonly result: StudioExperimentResult }): ReactElement {
  const ended = result.status === "scored" || result.status === "failed";
  return (
    <div className="experiment-result-values">
      <AnswerValue label="Answer" testId="experiment-result-output" kept={Object.hasOwn(result, "output")} value={result.output}
        missing={!ended ? "No answer yet" : result.runId === null ? "No answer" : "Open this turn to see its answer"} />
      <AnswerValue label="Reference output" testId="experiment-result-reference" kept={Object.hasOwn(result, "reference")} value={result.reference}
        missing="No reference output" />
    </div>
  );
}

/** One labelled value in the read-only value view, or what stands in for it. */
export function AnswerValue({ label, testId, kept, value, missing }: {
  readonly label: string; readonly testId: string; readonly kept: boolean; readonly value: unknown; readonly missing: string;
}): ReactElement {
  return (
    <div className="experiment-value">
      <span className="value-label quiet">{label}</span>
      {kept ? <ValueView value={value} mode="pretty" testId={testId} empty="(empty)" /> : <span className="quiet">{missing}</span>}
    </div>
  );
}

function verdict(result: StudioExperimentResult): ReactElement | string {
  if (result.status === "pending") return "Queued";
  if (result.status === "running") return <StatusMark look={NODE_STATUS_LOOK.running} compact />;
  // Its run stopped for a person (an approval): open it to answer; it is scored once it ends.
  if (result.status === "waiting") return <StatusMark look={NODE_STATUS_LOOK.waiting} compact />;
  if (Object.hasOwn(result, "notScored")) return "Not scored: no reference output";
  if (result.status === "failed" || result.score === null) return result.runId !== null && stoppedWords(result) !== undefined ? "Stopped" : "Did not run";
  return `${result.score.toFixed(2)} · ${result.passed === true ? "passed" : "failed"}`;
}

