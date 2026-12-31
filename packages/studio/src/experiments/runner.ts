// Running an experiment (dataset × preset) in the background: one concern. Everything that can be refused
// is checked before it starts (the entry runs here, the dataset has rows, the split has some, core accepts the
// evaluators, the preset fits the entry); the preset is pinned to one version so every row runs the same configuration.
// Then the rows run (one after another, or in a pool of `concurrency` runs; each row `repetitions` times, a row's
// repetitions together in the results), each as an ordinary stateless Studio run of the entry (the same
// execution path as `POST /runs`: stored, streamed, cancellable, queued while `--max-concurrent-runs` runs
// already execute: row-run.ts) whose input is the row's input and whose
// metadata carries `studioExperiment`. When a run ends, the run as the store holds it is scored, and the
// experiment's file is written again, so progress shows while the next row runs. A run that stops for a
// person (an approval) has not ended: its row reads `waiting` until someone answers it (wait-for-person.ts), and it gives
// its place in the pool back, so the rows behind it run meanwhile.
// Each result pins its row's reference output when the experiment starts and keeps its run's output once the run
// ended; an evaluator that scores against the reference is given the row's (evaluators.ts), and a row with none is
// not scored (`notScored: "no_reference"`) while the next row runs.

import { createId, type JsonObject, type JsonValue } from "@omega/core";
import {
  invalidExperiment, parseStudioExperimentEvaluators, StudioEvaluatorError, StudioProtocolError, studioPresetRunOf,
  STUDIO_EXPERIMENT_DEFAULT_EVALUATORS, STUDIO_EXPERIMENT_METADATA_KEY, STUDIO_EXPERIMENT_OUTPUT_MAX_BYTES,
  STUDIO_EXPERIMENT_ROW_LIMIT, STUDIO_EXPERIMENT_RUN_LIMIT, STUDIO_EXPERIMENTS_PROTOCOL,
  type StudioDatasetRow, type StudioExperiment, type StudioExperimentCreateRequest, type StudioExperimentResult, type StudioExperimentRunTag,
  type StudioExperimentEvaluator, type StudioExperimentEvaluatorRef, type StudioPresetRef
} from "@omega/studio-protocol";
import type { WorkflowEvalSuite } from "@omega/core";
import { assertServerChatTurn } from "../chat/server-turns.js";
import { datasetScopeKey, UNSTAMPED_DATASET_KEY } from "../datasets/scope.js";
import { studioDatasets } from "../datasets/store.js";
import { studioEvaluators } from "../evaluators/store.js";
import { assertExperimentPresetCurrent } from "../presets/incarnation.js";
import { withStudioPreset } from "../presets/resolve.js";
import type { StudioPresetDecision } from "../presets/decision.js";
import type { StudioExecutionContext } from "../run-execution.js";
import type { StudioServerState } from "../routes/route.js";
import { checkEvaluators, experimentSuite, rowJudges, scoreRun, usesReference } from "./evaluators.js";
import { runExperimentRow } from "./row-run.js";
import { cancelledCopy, interruptedCopy, publicExperiment, studioExperiments, type StoredStudioExperiment } from "./store.js";
import { stoppedForAPerson, waitForRunToEnd } from "./wait-for-person.js";
import { StudioReviewerNotes } from "../content-lane/reviewer-notes.js";
import { cancelStudioRunWith } from "../runs/cancel.js";
import { stampedMetadata } from "../threads/thread-stamp.js";
import type { StudioThreadRow } from "../threads/thread-store.js";

interface ActiveExperimentControl {
  readonly controller: AbortController;
  readonly activeRunIds: Set<string>;
  readonly settled: Promise<void>;
}

const activeExperiments = new Map<string, ActiveExperimentControl>();

/** Checks the request, writes the experiment (every row pending) and starts its rows in the background. */
export function startStudioExperiment(
  state: StudioServerState, request: StudioExperimentCreateRequest, scope?: Readonly<Record<string, string>>, decisions?: readonly StudioPresetDecision[]
): StudioExperiment {
  state.controls.deploymentStop.assertRunning();
  const execution = runnableEntry(state, request.entry);
  const datasets = studioDatasets(state.devStore);
  let all: readonly StudioDatasetRow[];
  let datasetVersion: number;
  if (request.datasetVersion !== undefined) {
    const datasetSnapshot = datasets.getVersion(request.dataset, request.datasetVersion, scope);
    all = datasetSnapshot.rows;
    datasetVersion = datasetSnapshot.version;
  } else {
    const current = datasets.getWithVersion(request.dataset, scope);
    all = current.dataset.rows;
    datasetVersion = current.version;
  }
  if (all.length === 0) throw invalidExperiment("$.dataset", `${request.dataset} has no rows yet`);
  const split = request.split;
  const rows = split === undefined ? all : all.filter((row) => row.split === split);
  if (rows.length === 0) throw invalidExperiment("$.split", `${request.dataset} has no rows in the split ${split}`);
  if (rows.length > STUDIO_EXPERIMENT_ROW_LIMIT) throw invalidExperiment("$.dataset", `${request.dataset} has more than ${STUDIO_EXPERIMENT_ROW_LIMIT} rows`);
  const repetitions = request.repetitions ?? 1;
  const concurrency = request.concurrency ?? 1;
  if (rows.length * repetitions > STUDIO_EXPERIMENT_RUN_LIMIT) {
    throw invalidExperiment("$.repetitions", `${rows.length} rows run ${repetitions} times each would make ${rows.length * repetitions} runs; an experiment keeps at most ${STUDIO_EXPERIMENT_RUN_LIMIT}`);
  }
  for (const row of rows) assertServerChatTurn(row.input);
  // One run per row and repetition, a row's repetitions together: this list is the experiment's results, in order.
  const runs = rows.flatMap((row, rowIndex) => Array.from({ length: repetitions }, (_, again) => ({ row, rowIndex, repetition: again + 1 })));
  const evaluators = resolveEvaluators(state, Object.hasOwn(request, "evaluators") ? request.evaluators : undefined, scope);
  const id = createId("experiment");
  // Provenance belongs to the stored experiment, not core's judge spec.
  // Below a full pass mark a check may fail, unless it says itself that it is required.
  const optional = (request.passMark ?? 1) < 1 ? { required: false } : {};
  const judges = evaluators.map((evaluator) => { const judge = { ...optional, ...evaluator }; delete judge.source; return judge; });
  const suite = experimentSuite(id, rows, judges, request.passMark);
  checkEvaluators(judges, execution.fixture.workflow);
  // The preset as it resolves now (named, the entry's default, or none), pinned to that version for every row.
  const probe = withStudioPreset(state, request.entry, { input: rows[0]!.input, ...(request.preset === undefined ? {} : { preset: request.preset }) }, undefined, scope, decisions);
  const preset = studioPresetRunOf(probe.metadata);
  const pinned: StudioPresetRef | null = preset === undefined ? null : { id: preset.id, version: preset.version, ...(preset.incarnation === undefined ? {} : { incarnation: preset.incarnation }) };
  const at = new Date().toISOString();
  const experiment: StoredStudioExperiment = {
    protocol: STUDIO_EXPERIMENTS_PROTOCOL, id, dataset: request.dataset, datasetVersion, entryId: request.entry,
    name: request.name ?? `${request.dataset} · ${preset === undefined ? "as written" : `${preset.name} v${preset.version}`}`,
    preset: preset === undefined ? null : { id: preset.id, name: preset.name, version: preset.version },
    status: "running", total: runs.length, done: 0, scored: 0, passed: 0, score: null, createdAt: at, updatedAt: at, endedAt: null, problem: null,
    ...(request.concurrency === undefined ? {} : { concurrency }), ...(request.repetitions === undefined ? {} : { repetitions }), ...(split === undefined ? {} : { split }), ...(request.passMark === undefined ? {} : { passMark: request.passMark }),
    evaluators: [...evaluators], results: runs.map((run, index) => pendingResult(run.row, index, run.repetition)),
    owner: { pid: process.pid, server: execution.server },
    ...(datasetScopeKey(scope) === UNSTAMPED_DATASET_KEY ? {} : { datasetKey: datasetScopeKey(scope) })
  };
  const scopeThread: StudioThreadRow | undefined = scope !== undefined && Object.keys(scope).length > 0
    ? {
        id: createId("thread"),
        entryId: request.entry,
        name: experiment.name,
        metadata: stampedMetadata({ [STUDIO_EXPERIMENT_METADATA_KEY]: id }, scope),
        createdAt: at,
        updatedAt: at
      }
    : undefined;
  const store = studioExperiments(state.devStore);
  store.save(experiment);
  const done = store.begin(id);
  const controller = new AbortController();
  const activeRunIds = new Set<string>();
  // Every row's failure is caught where it happens; should anything else throw, the experiment reads as
  // interrupted once this process no longer runs it (store.ts), and the process goes on.
  const settled = runRows(state, experiment, runs, concurrency, suite, judges, pinned, scopeThread, controller.signal, activeRunIds)
    .catch(() => undefined)
    .finally(() => {
      activeExperiments.delete(id);
      done();
    });
  activeExperiments.set(id, { controller, activeRunIds, settled });
  return publicExperiment(experiment);
}

/**
 * Cancels a running experiment (aborting its loop and cancelling any active or queued row runs), scoped by tenant.
 * Returns the updated experiment once cancelled. 404 if missing/out-of-scope; 409 if already completed or interrupted.
 */
export async function cancelStudioExperiment(
  state: StudioServerState, id: string, scope?: Readonly<Record<string, string>>
): Promise<StudioExperiment> {
  const store = studioExperiments(state.devStore);
  const current = store.get(id, scope);
  if (current.status === "cancelled") return current;
  if (current.status !== "running") {
    throw new StudioProtocolError("experiment_not_cancellable", `Experiment ${current.name} already ended (${current.status}).`, 409, { experimentId: id, status: current.status });
  }
  const active = activeExperiments.get(id);
  if (active === undefined) {
    throw new StudioProtocolError("experiment_not_cancellable", `Experiment ${current.name} is running in another process and cannot be cancelled here.`, 409, { experimentId: id, status: current.status });
  }
  active.controller.abort(new Error("Experiment cancelled"));
  const runIds = [...active.activeRunIds];
  await Promise.all(runIds.map((runId) => cancelStudioRunWith(state, runId, "interrupt").catch(() => undefined)));
  await Promise.race([active.settled, new Promise<void>((resolve) => setTimeout(resolve, 5_000))]);
  return store.get(id, scope);
}

function resolveEvaluators(
  state: StudioServerState,
  value: StudioExperimentCreateRequest["evaluators"],
  scope?: Readonly<Record<string, string>>
): StudioExperimentEvaluator[] {
  const requested = parseStudioExperimentEvaluators(value ?? STUDIO_EXPERIMENT_DEFAULT_EVALUATORS, "request");
  const resolved = requested.map((item, index) => {
    if (!Object.hasOwn(item, "ref")) return item as StudioExperimentEvaluator;
    const [name, version] = (item as StudioExperimentEvaluatorRef).ref.split("@");
    try {
      const entry = studioEvaluators(state.devStore).get(name!, version === undefined ? undefined : Number(version), scope);
      const id = Object.hasOwn(entry.judge, "id") ? entry.judge.id ?? entry.name : entry.name;
      return { ...entry.judge, id, source: { name: entry.name, version: entry.version } };
    } catch (error) {
      if (error instanceof StudioEvaluatorError && (error.code === "evaluator_not_found" || error.code === "version_not_found")) {
        throw invalidExperiment(`$.evaluators[${index}].ref`, `${error.code}: ${error.message}`);
      }
      throw error;
    }
  });
  // Includes collisions between inline ids, explicit registry judge ids, and registry-name defaults.
  return parseStudioExperimentEvaluators(resolved, "resolved");
}

/** One run to make: a row, and which time it runs. */
interface PlannedRun { readonly row: StudioDatasetRow; readonly rowIndex: number; readonly repetition: number }

async function runRows(
  state: StudioServerState, start: StoredStudioExperiment, runs: readonly PlannedRun[], concurrency: number, suite: WorkflowEvalSuite,
  judges: readonly StudioExperimentEvaluator[], preset: StudioPresetRef | null,
  scopeThread: StudioThreadRow | undefined, signal: AbortSignal, activeRunIds: Set<string>
): Promise<void> {
  const store = studioExperiments(state.devStore);
  let experiment = start;
  const write = (next: StoredStudioExperiment) => {
    experiment = next;
    try { store.save(next); } catch { /* the folder went away (Studio closed); the experiment cannot be written */ }
  };
  const setResult = (index: number, result: StudioExperimentResult) => {
    const results = experiment.results.map((item, at) => (at === index ? result : item));
    write({ ...experiment, ...tally(results), results, updatedAt: new Date().toISOString() });
  };
  // A pool of `concurrency` workers takes the next run in order. A run that stops for a person gives its place back: the
  // next one starts beside it, and the experiment ends once those have ended too. A run whose Studio closed under it, or that
  // is waiting for a person when Studio closes, stops the pool taking more: the experiment ends interrupted once the others settle.
  let next = 0;
  let stop: string | undefined;
  const waiting = new Set<number>();
  const rows: Promise<void>[] = [];
  const work = async (): Promise<void> => {
    while (stop === undefined && !signal.aborted && next < runs.length) {
      const index = next;
      next += 1;
      const planned = runs[index]!;
      if (state.reads.registry.closing) { stop = "Studio closed before every row had run."; return; }
      if (signal.aborted) return;
      setResult(index, { ...experiment.results[index]!, status: "running" });
      let giveBack = (): void => undefined;
      const placeFree = new Promise<void>((resolve) => { giveBack = resolve; });
      const row = runRow(state, experiment, planned, index, suite, judges, preset, scopeThread, signal, activeRunIds, (patch) => {
        setResult(index, { ...experiment.results[index]!, ...patch });
      }, { waiting, giveBack }).then((result) => {
        setResult(index, result);
        // Studio closed while this row's run waited for a person: the run stays waiting; the experiment stops here.
        if (result.status === "waiting") stop = "Studio closed while a row's run was waiting for a person.";
      });
      rows.push(row);
      await Promise.race([row, placeFree]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, runs.length) }, work));
  await Promise.all(rows);
  if (signal.aborted) {
    write(cancelledCopy(experiment, new Date().toISOString()));
    return;
  }
  if (stop !== undefined) {
    write(interruptedCopy(experiment, new Date().toISOString(), stop));
    return;
  }
  const at = new Date().toISOString();
  write({ ...experiment, status: "completed", updatedAt: at, endedAt: at });
}

/**
 * Runs one row as a Studio run and scores the stored run once it has ended; a row that cannot run fails, and
 * the next one runs. A run that stops for a person has not ended: the row reads `waiting` until it does, and gives its place back.
 */
async function runRow(
  state: StudioServerState, experiment: StoredStudioExperiment, planned: PlannedRun, index: number, suite: WorkflowEvalSuite,
  judges: readonly StudioExperimentEvaluator[], preset: StudioPresetRef | null,
  scopeThread: StudioThreadRow | undefined, signal: AbortSignal, activeRunIds: Set<string>,
  progress: (patch: Partial<StudioExperimentResult>) => void,
  /** The rows waiting for a person now, and what lets the next row start in this one's place. */
  pool: { readonly waiting: Set<number>; readonly giveBack: () => void }
): Promise<StudioExperimentResult> {
  const { row, repetition } = planned;
  const base = experiment.results[index]!;
  let runId: string | null = null;
  try {
    if (signal.aborted) return { ...base, status: "failed", runId: null, error: "Experiment was cancelled before this row ran." };
    const execution = runnableEntry(state, experiment.entryId);
    const tag: StudioExperimentRunTag = { id: experiment.id, dataset: experiment.dataset, rowId: row.id, index, ...(experiment.repetitions === undefined ? {} : { repetition }) };
    // One session per row, as core's eval runner gives each case (`workflow-eval-<suite>-<case>`). The tag is
    // the server's alone (a client's run request may not carry it), so it is added once the preset resolved.
    // An experiment pinned before incarnations holds no incarnation: its rows follow the legacy rule (a failed row, not a failed experiment).
    if (preset !== null) assertExperimentPresetCurrent(state, preset, experiment.createdAt);
    // The rows run the preset the experiment's start resolved and decided (pinned above), never another: that is their decision.
    const presetted = withStudioPreset(state, experiment.entryId, { input: row.input, preset, sessionId: `experiment-${experiment.id}-${row.id}${repetition === 1 ? "" : `-r${repetition}`}` },
      undefined, undefined, [{ id: preset?.id ?? null, readable: true }]);
    const { entry: _entry, ...resolved } = presetted;
    const runRequest = { ...resolved, metadata: { ...(resolved.metadata ?? {}), [STUDIO_EXPERIMENT_METADATA_KEY]: tag as unknown as JsonObject } };
    // Under the server's run limit, as a run request is: a row with no free slot waits queued (row-run.ts).
    const ran = await runExperimentRow(state, execution, experiment.entryId, runRequest, (id) => {
      runId = id;
      activeRunIds.add(id);
      progress({ runId: id });
      if (signal.aborted) void cancelStudioRunWith(state, id, "interrupt").catch(() => undefined);
    }, { ...(scopeThread === undefined ? {} : { scopeThread }), signal });
    if (ran === "cancelled" || signal.aborted) {
      return { ...base, status: "failed", runId, runStatus: "cancelled", error: "Experiment was cancelled." };
    }
    if (ran === "closed-before-start") return { ...base, status: "failed", runId, runStatus: "queued", error: "Studio closed before this row's run started." };
    const stopped = runId === null ? undefined : await stoppedForAPerson(state, runId);
    if (runId !== null && stopped !== undefined) {
      progress({ status: "waiting", runStatus: stopped });
      pool.waiting.add(index);
      pool.giveBack();
      const end = await waitForRunToEnd(state, runId, { signal, waiting: () => pool.waiting.size });
      if (signal.aborted) return { ...base, status: "failed", runId, runStatus: end.kind === "closing" ? "cancelled" : (end.status ?? "cancelled"), error: "Experiment was cancelled." };
      if (end.kind === "closing") return { ...base, status: "waiting", runId, runStatus: stopped };
      if (!end.finished) {
        return { ...base, status: "failed", runId, runStatus: end.status ?? null, error: `This row's run was ${end.status} while it waited for a person; it was not scored.` };
      }
    }
    // Score the run as the store holds it: what a result links to is what was scored.
    const stored = runId === null ? undefined : await state.devStore.runs.get(runId);
    if (stored === undefined) throw new Error("The run was not stored.");
    const notes = state.calls.contentLane === "off" ? new StudioReviewerNotes(stored.input.metadata, stored.run) : undefined;
    if (notes !== undefined) for (const decision of await state.controls.interrupts.toolReviewNotes(stored.id)) notes.readDecision(decision);
    const output = keptOutput(notes?.redactContent(stored.run.output) ?? stored.run.output);
    const reference = Object.hasOwn(base, "reference") ? base.reference : undefined;
    if (usesReference(judges) && reference === undefined) {
      return {
        ...base, status: "failed", runId, runStatus: stored.status, ...output, notScored: "no_reference",
        error: "Not scored: no reference output for this row, and a check compares the answer with it."
      };
    }
    const scored = scoreRun(suite, execution.fixture.workflow, stored.run, [], reference === undefined ? undefined : rowJudges(judges, reference));
    return {
      ...base, status: "scored", runId, runStatus: stored.status, score: scored.score, passed: scored.passed, judges: notes?.redact(scored.judges) ?? scored.judges, error: null, ...output
    };
  } catch (error) {
    return { ...base, status: "failed", runId, error: error instanceof Error ? error.message : String(error) };
  } finally {
    pool.waiting.delete(index);
    if (runId !== null) activeRunIds.delete(runId);
  }
}

function tally(results: readonly StudioExperimentResult[]): Pick<StudioExperiment, "done" | "scored" | "passed" | "score"> {
  const scored = results.filter((result) => result.status === "scored");
  return {
    done: results.filter((result) => result.status === "scored" || result.status === "failed").length,
    scored: scored.length,
    passed: scored.filter((result) => result.passed === true).length,
    score: scored.length === 0 ? null : scored.reduce((sum, result) => sum + (result.score ?? 0), 0) / scored.length
  };
}

function pendingResult(row: StudioDatasetRow, index: number, repetition: number): StudioExperimentResult {
  const reference = Object.hasOwn(row, "output") && row.output !== null ? { reference: row.output } : {};
  return { index, rowId: row.id, repetition, status: "pending", runId: null, runStatus: null, score: null, passed: null, judges: [], error: null, ...reference };
}

/** A run's output as its result keeps it: none when it is over the size a result keeps (it stays on the run). */
function keptOutput(value: unknown): { readonly output?: JsonValue } {
  const output = (value === undefined ? null : value) as JsonValue;
  return new TextEncoder().encode(JSON.stringify(output)).byteLength > STUDIO_EXPERIMENT_OUTPUT_MAX_BYTES ? {} : { output };
}

/** The execution context of an entry this server can run: 404 for no such entry, 409 when it cannot run here. */
function runnableEntry(state: StudioServerState, entryId: string): StudioExecutionContext {
  const entry = state.entries.get(entryId);
  if (entry === undefined) throw new StudioProtocolError("entry_not_found", `No entry has the id ${JSON.stringify(entryId)}`, 404, { entryId });
  const execution = state.executions.get(entryId);
  if (execution !== undefined) return execution;
  const why = entry.body === undefined ? `failed to load: ${entry.loadError?.message ?? "unknown error"}` : "cannot run here (no runnable workflow)";
  throw new StudioProtocolError("entry_unavailable", `Entry ${JSON.stringify(entryId)} ${why}`, 409, { entryId });
}
