// Compare (the change-and-experiment loop): one experiment against another of the same entry on the same dataset,
// typically the same rows under another setting. "Compare with" lists the other experiments that have ended; choosing
// one reads the server's comparison (core's compareWorkflowEvalRuns) and says the verdict the checks give (Better,
// Worse, Mixed, Changed or Same), what decided it, and each row before and after. What the checks do not read (time,
// path length) is said apart, in one quiet line, and never makes a verdict. Nothing shows until something is chosen.
// Each row shows both test runs' answers side by side with the test's reference output (when the results kept them),
// and "Got worse", offered only when some test got worse, lists just those. How many got worse is said first: the mean over all
// tests can move by less than chance would while one test fails every time.

import { useState, type ReactElement } from "react";
import {
  STUDIO_COMPARE_VERDICT_WORDS, type StudioCompareChange, type StudioCompareMetricsSummary, type StudioCompareRow, type StudioCompareRowSide,
  type StudioCompareVerdict, type StudioDatasetRow, type StudioExperimentSummary
} from "@omega/studio-protocol/client";
import { useLoad } from "../app/hooks.js";
import { testInputWords } from "../datasets/test-words.js";
import { TwoWaySwitch } from "../state/ValueView.js";
import { AnswerValue } from "./ExperimentResults.js";
import { startedWords } from "./started-words.js";

export interface ExperimentCompareProps {
  /** The experiment shown (the candidate). */
  readonly experiment: StudioExperimentSummary;
  /** Other experiments of the same entry on the same dataset, newest first. */
  readonly others: readonly StudioExperimentSummary[];
  readonly rows: readonly StudioDatasetRow[];
}

const CHECKS = new Set(["status", "coverage", "failure", "judge", "score"]);

export function ExperimentCompare({ experiment, others, rows }: ExperimentCompareProps): ReactElement | null {
  const [baselineId, setBaselineId] = useState("");
  const ended = others.filter((other) => other.id !== experiment.id && other.status !== "running");
  if (experiment.status === "running" || ended.length === 0) return null;
  return (
    <section className="experiment-compare" data-testid="experiment-compare">
      <label className="experiment-compare-choice">
        <span className="quiet">Compare with</span>
        <select className="preset-select" data-testid="compare-with" value={baselineId} onChange={(event) => setBaselineId(event.target.value)}>
          <option value="">Choose a test run…</option>
          {ended.map((other) => <option key={other.id} value={other.id}>{optionLabel(other, others)}</option>)}
        </select>
      </label>
      {baselineId !== "" && <Comparison candidateId={experiment.id} baselineId={baselineId} baseline={ended.find((item) => item.id === baselineId)} others={others} rows={rows} />}
    </section>
  );
}

function Comparison({ candidateId, baselineId, baseline, others, rows }: {
  readonly candidateId: string; readonly baselineId: string; readonly baseline: StudioExperimentSummary | undefined;
  readonly others: readonly StudioExperimentSummary[];
  readonly rows: readonly StudioDatasetRow[];
}): ReactElement {
  const loaded = useLoad(`compare:${candidateId}:${baselineId}`, (api) => api.compareExperiments(candidateId, baselineId));
  const [only, setOnly] = useState<RowFilter>("all");
  if (loaded.state === "loading") return <p className="muted">Comparing…</p>;
  if (loaded.state === "failed") return <p className="problem" role="alert" data-testid="compare-problem">{loaded.message}</p>;
  const comparison = loaded.value;
  const checks = comparison.changes.filter((change) => CHECKS.has(change.metric) && change.direction !== "unchanged");
  const other = comparison.changes.filter((change) => !CHECKS.has(change.metric) && change.metric !== "identity" && change.metric !== "lineage");
  const worse = comparison.rows.filter((row) => row.direction === "regressed");
  const shown = only === "regressed" && worse.length > 0 ? worse : comparison.rows;
  const withinNoise = comparison.withinNoise === true;
  return (
    <div className="experiment-comparison" data-testid="comparison" data-verdict={comparison.verdict} data-status={comparison.status}
      data-within-noise={withinNoise ? "true" : "false"}>
      <p className="compare-verdict" role="status" data-testid="compare-verdict">
        {worse.length > 0 && <strong data-testid="compare-worse">{`${worse.length} ${worse.length === 1 ? "test" : "tests"} got worse. `}</strong>}
        <strong>{STUDIO_COMPARE_VERDICT_WORDS[comparison.verdict]}</strong> {against(comparison.verdict)} {baseline === undefined ? "the other test run" : `${baseline.name} · ${startedWords(baseline, others)}`}
        {withinNoise && worse.length === 0 && comparison.verdict !== "same" && (
          <span className="compare-noise-badge" data-testid="compare-within-noise-badge">Within noise</span>
        )}
      </p>
      {withinNoise && comparison.noise !== undefined && (
        <p className="quiet compare-noise-note" data-testid="compare-within-noise">
          {worse.length === 0 ? `Within noise: ${comparison.noise.reason}`
            : "The mean score over all tests moved by no more than chance could move it. That says nothing about the tests that got worse: look at each of them."}
        </p>
      )}
      {comparison.metrics !== undefined && <CompareMetricsStrip metrics={comparison.metrics} />}
      {checks.length > 0 && (
        <ul className="compare-checks" aria-label="What the checks say" data-testid="compare-checks">
          {checks.map((change) => <li key={change.id} data-change={change.id} data-direction={change.direction}>{changeWords(change)}</li>)}
        </ul>
      )}
      {other.length > 0 && <p className="quiet compare-other" data-testid="compare-other">Not checks, so not in the verdict: {other.map(changeWords).join("; ")}</p>}
      {worse.length > 0 && (
        <TwoWaySwitch label="Tests shown" testId="compare-filter" value={only} onChange={setOnly}
          options={[{ value: "all", label: "All tests" }, { value: "regressed", label: `Got worse (${worse.length})` }]} />
      )}
      <ol className="experiment-results" aria-label="Tests before and after" data-testid="compare-rows">
        {shown.map((row) => <CompareRow key={row.rowId} row={row} input={rows.find((item) => item.id === row.rowId)?.input ?? row.input} />)}
      </ol>
    </div>
  );
}

function CompareMetricsStrip({ metrics }: { readonly metrics: StudioCompareMetricsSummary }): ReactElement {
  const { baseline: b, candidate: c, delta: d } = metrics;
  const items: readonly [string, string, string][] = [
    ["cost", "Cost", `${fmtUsd(b.costUsd)} → ${fmtUsd(c.costUsd)}${fmtDelta(d.costUsd, fmtUsd)}`],
    ["tokens", "Tokens", `${fmtTok(b.totalTokens)} → ${fmtTok(c.totalTokens)}${d.totalTokens === null ? "" : ` (${d.totalTokens >= 0 ? "+" : ""}${Math.round(d.totalTokens)})`}`],
    ["duration", "Duration", `${fmtDur(b.durationMs)} → ${fmtDur(c.durationMs)}${fmtDelta(d.durationMs, fmtDur)}`]
  ];
  return (
    <dl className="compare-metrics" data-testid="compare-metrics" aria-label="Cost, tokens and duration">
      {items.map(([id, label, value]) => (
        <div key={id} className="compare-metric" data-testid={`compare-metric-${id}`}>
          <dt className="quiet">{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function CompareRow({ row, input }: { readonly row: StudioCompareRow; readonly input: unknown }): ReactElement {
  const beforeMeta = sideMetricsWord(row.baseline);
  const afterMeta = sideMetricsWord(row.candidate);
  return (
    <li className="experiment-result compare-row" data-testid="compare-row" data-row-id={row.rowId} data-direction={row.direction}>
      <span className="experiment-result-input">{input === undefined ? "A test removed since" : testInputWords(input)}</span>
      <span className="compare-side" data-testid="compare-before">{sideWord(row.baseline)}{beforeMeta === "" ? "" : ` (${beforeMeta})`}</span>
      <span className="compare-side" data-testid="compare-after">→ {sideWord(row.candidate)}{afterMeta === "" ? "" : ` (${afterMeta})`}</span>
      {(kept(row.baseline) || kept(row.candidate) || Object.hasOwn(row, "reference")) && (
        <div className="experiment-result-values compare-values">
          <AnswerValue label="Answer before" testId="compare-output-before" kept={kept(row.baseline)} value={row.baseline?.output} missing={noAnswer(row.baseline)} />
          <AnswerValue label="Answer after" testId="compare-output-after" kept={kept(row.candidate)} value={row.candidate?.output} missing={noAnswer(row.candidate)} />
          <AnswerValue label="Reference output" testId="compare-reference" kept={Object.hasOwn(row, "reference")} value={row.reference} missing="No reference output" />
        </div>
      )}
    </li>
  );
}

type RowFilter = "all" | "regressed";

/** The side's result kept its run's output. */
function kept(side: StudioCompareRowSide | null): boolean {
  return side !== null && Object.hasOwn(side, "output");
}

function noAnswer(side: StudioCompareRowSide | null): string {
  if (side === null) return "Not in that test run";
  return side.runId === null ? "No answer" : "Open the turn to see its answer";
}

function against(verdict: StudioCompareVerdict): string {
  return verdict === "better" || verdict === "worse" ? "than" : verdict === "same" ? "as" : verdict === "changed" ? "from" : "against";
}

/** Core's metrics, in the page's words (a metric core adds later is said by its own label). */
const CHANGE_WORDS: Readonly<Record<string, { readonly words: string; readonly unit?: string }>> = {
  "status.passed": { words: "Every test passes" }, "coverage.cases": { words: "Tests" }, "coverage.passedCases": { words: "Tests passing" },
  "failure.failedCases": { words: "Tests failing" }, "failure.workflowFailures": { words: "Turns that failed" },
  "failure.waitingRuns": { words: "Turns waiting for you" }, "judge.failedRequired": { words: "Required checks failing" },
  "judge.failed": { words: "Checks failing" }, "score.overall": { words: "Mean score" }, "score.minimumCase": { words: "Lowest test score" },
  "duration.averageMs": { words: "average turn time", unit: " ms" }, "trajectory.maxSupersteps": { words: "most steps in a turn" },
  "trajectory.agentRuns": { words: "agent steps" }, "trajectory.toolCalls": { words: "tool calls" }
};

function changeWords(change: StudioCompareChange): string {
  const known = CHANGE_WORDS[change.id];
  const unit = known?.unit ?? "";
  return `${known?.words ?? change.label} ${show(change.from)}${unit} → ${show(change.to)}${unit}`;
}

/** The name (with its setting), when it started and its mean score: test runs of one set and setting share the first. */
function optionLabel(experiment: StudioExperimentSummary, all: readonly StudioExperimentSummary[]): string {
  const setting = settingOf(experiment);
  const named = experiment.name.toLowerCase().includes(setting.toLowerCase()) ? experiment.name : `${experiment.name} · ${setting}`;
  return `${named} · ${startedWords(experiment, all)}${experiment.score === null ? "" : ` · mean ${experiment.score.toFixed(2)}`}`;
}

function sideWord(side: StudioCompareRowSide | null): string {
  if (side === null) return "not in it";
  if (side.passed === null || side.score === null) return "not scored";
  return `${side.passed ? "passed" : "failed"} ${side.score.toFixed(2)}`;
}

function settingOf(experiment: StudioExperimentSummary): string {
  return experiment.preset === null ? "as written" : `${experiment.preset.name} v${experiment.preset.version}`;
}

function show(value: unknown): string {
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (typeof value === "number") return Number.isInteger(value) ? String(value) : value.toFixed(2);
  return value === null || value === undefined ? "—" : String(value);
}

const fmtUsd = (v: number | null | undefined): string => (v == null ? "not priced" : `$${v < 0.01 ? v.toFixed(4) : v.toFixed(2)}`);
const fmtTok = (v: number | null | undefined): string => (v == null ? "—" : `${Math.round(v)} tok`);
const fmtDur = (ms: number | null | undefined): string => (ms == null ? "—" : ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`);
const fmtDelta = (d: number | null, fn: (n: number) => string): string => (d == null ? "" : ` (${d >= 0 ? "+" : "-"}${fn(Math.abs(d))})`);

function sideMetricsWord(side: StudioCompareRowSide | null): string {
  if (side === null) return "";
  return [
    typeof side.costUsd === "number" ? fmtUsd(side.costUsd) : "",
    typeof side.totalTokens === "number" ? fmtTok(side.totalTokens) : "",
    typeof side.durationMs === "number" ? fmtDur(side.durationMs) : ""
  ].filter(Boolean).join(" · ");
}


