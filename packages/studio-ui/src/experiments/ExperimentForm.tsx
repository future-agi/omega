// Running the tests shown (a test run: tests × setting): which setting they run with ("As written" or one of the
// agent's settings; the composer's choice to begin with), the checks each turn is held to (in the spec's words, steps
// by their names on the map), and "Run tests". It says, before anything runs, that a tool call that asks first is
// approved in these turns (§6.15; the server does it, tool-approvals/registry.ts). It runs in the background: the form
// answers at once, and the chip shows how far it is.

import { useState, type FormEvent, type ReactElement } from "react";
import { STUDIO_EXPERIMENT_CONCURRENCY_MAX, STUDIO_EXPERIMENT_REPETITIONS_MAX, type StudioGraphDocument } from "@omega/studio-protocol/client";
import { nodeName } from "../graph/node-words.js";
import { usePresets } from "../presets/usePresets.js";
import { datasetsChanged, refusedProps, rememberExperiment, useDatasetRefusal, useDatasetWrite } from "../datasets/useDatasets.js";
import { RefusedNote } from "../connection/RefusedNote.js";
import { DEFAULT_EVALUATOR_FORM, EVALUATOR_CHOICES, evaluatorsOf, REFERENCE_CHOICE, type EvaluatorChoiceId, type EvaluatorForm, type StepResolver } from "./evaluator-choices.js";
import { SavedEvaluatorPicker, type SavedCheck } from "./SavedEvaluatorPicker.js";
import { PresetVersionPicker } from "./PresetVersionPicker.js";
import { passMarkOf } from "./pass-mark.js";

/** A step typed by its name on the map (or its id), any case: its node id. */
export function stepResolver(graph: StudioGraphDocument | undefined): StepResolver {
  return (typed) => {
    const wanted = typed.trim().toLowerCase();
    return graph?.nodes.find((node) => nodeName(node).toLowerCase() === wanted || node.id.toLowerCase() === wanted)?.id;
  };
}

export interface ExperimentFormProps {
  readonly entryId: string;
  readonly graph?: StudioGraphDocument | undefined;
  readonly dataset: string;
  /** Optional pinned dataset version to run against; absent runs the current version. */
  readonly datasetVersion?: number | undefined;
  readonly rows: number;
  /** How many of the tests have a reference output: the reference check is offered only when some do. */
  readonly references?: number;
  /** The splits the tests belong to, when any do: the form offers to run one of them. */
  readonly splits?: readonly string[];
  readonly onStarted: (experimentId: string) => void;
}

export function ExperimentForm({ entryId, graph, dataset, datasetVersion, rows, references = 0, splits = [], onStarted }: ExperimentFormProps): ReactElement {
  const presets = usePresets(entryId);
  const [presetId, setPresetId] = useState<string | undefined>();
  const [pinned, setPinned] = useState<{ entryId: string; id: string; version: number } | undefined>();
  const [form, setForm] = useState<EvaluatorForm>(DEFAULT_EVALUATOR_FORM);
  const [saved, setSaved] = useState<readonly SavedCheck[]>([]);
  const [concurrency, setConcurrency] = useState("1");
  const [repetitions, setRepetitions] = useState("1");
  const [split, setSplit] = useState("");
  /** How many of the checks a test needs to pass; undefined: all of them. */
  const [needed, setNeeded] = useState<number>();
  const [problem, setProblem] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const write = useDatasetWrite("experiments:create");
  const refused = useDatasetRefusal("experiments:create");
  const chosen = presetId ?? presets.chosen?.id ?? "";
  const version = pinned?.entryId === entryId && pinned.id === chosen ? pinned.version : undefined;
  const toggle = (id: EvaluatorChoiceId, on: boolean) => {
    const checked = new Set(form.checked);
    if (on) checked.add(id); else checked.delete(id);
    setForm({ ...form, checked });
  };
  const checkCount = [...form.checked].filter((id) => references > 0 || id !== REFERENCE_CHOICE.id).length + saved.length;
  // "At least 3" after a check was taken away again is all of them.
  const enough = needed !== undefined && needed < checkCount ? needed : undefined;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (busy || refused !== null) return;
    const atOnce = wholeNumber(concurrency, STUDIO_EXPERIMENT_CONCURRENCY_MAX);
    if (atOnce === undefined) { setProblem(`Run at most ${STUDIO_EXPERIMENT_CONCURRENCY_MAX} tests at once: a whole number from 1 to ${STUDIO_EXPERIMENT_CONCURRENCY_MAX}.`); return; }
    const times = wholeNumber(repetitions, STUDIO_EXPERIMENT_REPETITIONS_MAX);
    if (times === undefined) { setProblem(`Repeat each test 1 to ${STUDIO_EXPERIMENT_REPETITIONS_MAX} times: a whole number.`); return; }
    // A reference check left checked when no test has a reference output any more is not offered, so not sent.
    const offered = references > 0 ? form : { ...form, checked: new Set([...form.checked].filter((id) => id !== REFERENCE_CHOICE.id)) };
    const made = offered.checked.size === 0 && saved.length > 0 ? { evaluators: [] } : evaluatorsOf(offered, stepResolver(graph));
    if ("problem" in made) { setProblem(made.problem); return; }
    const evaluators = [...made.evaluators, ...saved.map(({ ref }) => ({ ref }))];
    if (evaluators.length > 20) { setProblem("Choose at most 20 checks in total. Uncheck a check and try again."); return; }
    const ids = new Set<string>();
    const checks = [...made.evaluators.map((judge) => ({ id: (Object.hasOwn(judge, "id") ? judge.id : undefined) ?? judge.kind, label: judge.kind })), ...saved];
    for (const check of checks) {
      if (ids.has(check.id)) { setProblem(`${check.label} uses the same check ID (${check.id}) as another choice. Uncheck one of these checks and try again.`); return; }
      ids.add(check.id);
    }
    setProblem(undefined);
    setBusy(true);
    const preset = chosen === "" ? null : { id: chosen, ...(version === undefined ? {} : { version }) };
    const controls = {
      ...(datasetVersion === undefined ? {} : { datasetVersion }),
      ...(atOnce === 1 ? {} : { concurrency: atOnce }), ...(times === 1 ? {} : { repetitions: times }), ...(split === "" || !splits.includes(split) ? {} : { split }), ...(enough === undefined ? {} : { passMark: passMarkOf(enough, evaluators.length) })
    };
    void write.run((api) => api.startExperiment({ dataset, entry: entryId, preset, evaluators, ...controls })).then((started) => {
      setBusy(false);
      if (started === undefined) return;
      rememberExperiment(entryId, started.id);
      datasetsChanged();
      onStarted(started.id);
    });
  };
  return (
    <form className="experiment-form" data-testid="experiment-form" onSubmit={submit}>
      <h4 className="section-title">Run these tests</h4>
      {datasetVersion !== undefined && <p className="quiet" data-testid="experiment-form-dataset-version">{`Pinned to dataset v${datasetVersion}`}</p>}
      <p className="sheet-text" data-testid="experiment-about">{`Sends each of the ${rows} ${rows === 1 ? "test" : "tests"} to the agent${timesWords(repetitions, split === "" ? rows : undefined)}, ${atTheSameTime(concurrency)}, and checks every answer.`}</p>
      <p className="quiet experiment-approvals" data-testid="experiment-approvals">In tests, every tool call that asks first is approved. A step that asks a person waits for the answer; the other tests go on.</p>
      <label className="preset-field">
        <span>Agent</span>
        <select className="preset-select" data-testid="experiment-preset" value={chosen} onChange={(event) => { setPresetId(event.target.value); setPinned(undefined); }}>
          <option value="">As written</option>
          {(presets.catalog?.presets ?? []).map((preset) => <option key={preset.id} value={preset.id}>{`${preset.name} · v${preset.activeVersion}`}</option>)}
        </select>
      </label>
      {chosen !== "" && <PresetVersionPicker key={JSON.stringify([entryId, chosen])} presetId={chosen} version={version}
        onChange={(next) => { if (next !== undefined) setPresetId(chosen); setPinned(next === undefined ? undefined : { entryId, id: chosen, version: next }); }} />}
      <div className="experiment-controls">
        <label className="preset-field">
          <span>Tests at once</span>
          <input className="filter experiment-number" type="number" min={1} max={STUDIO_EXPERIMENT_CONCURRENCY_MAX} step={1} inputMode="numeric"
            data-testid="experiment-concurrency" value={concurrency} onChange={(event) => setConcurrency(event.target.value)} />
        </label>
        <label className="preset-field">
          <span>Times each test runs</span>
          <input className="filter experiment-number" type="number" min={1} max={STUDIO_EXPERIMENT_REPETITIONS_MAX} step={1} inputMode="numeric"
            data-testid="experiment-repetitions" value={repetitions} onChange={(event) => setRepetitions(event.target.value)} />
        </label>
        {splits.length > 0 && (
          <label className="preset-field">
            <span>Tests to run</span>
            <select className="preset-select" data-testid="experiment-split" value={split} onChange={(event) => setSplit(event.target.value)}>
              <option value="">All tests</option>
              {splits.map((name) => <option key={name} value={name}>{name}</option>)}
            </select>
          </label>
        )}
      </div>
      <fieldset className="preset-tools experiment-judges">
        <legend>Checks</legend>
        {(references > 0 ? [...EVALUATOR_CHOICES, REFERENCE_CHOICE] : EVALUATOR_CHOICES).map((choice) => (
          <div key={choice.id} className="experiment-judge">
            <label className="preset-check">
              <input type="checkbox" data-testid="experiment-judge" data-judge={choice.id} checked={form.checked.has(choice.id)}
                onChange={(event) => toggle(choice.id, event.target.checked)} />
              {choice.label}
            </label>
            {choice.field !== undefined && form.checked.has(choice.id) && (
              <input className="filter experiment-judge-text" aria-label={`${choice.label}: ${choice.field}`} placeholder={choice.field}
                data-testid="experiment-judge-text" data-judge={choice.id} value={form.text[choice.id] ?? ""}
                onChange={(event) => setForm({ ...form, text: { ...form.text, [choice.id]: event.target.value } })} />
            )}
          </div>
        ))}
      </fieldset>
      <SavedEvaluatorPicker selected={saved} onChange={setSaved} />
      {checkCount > 1 && (
        <label className="preset-field">
          <span>A test passes when</span>
          <select className="preset-select" data-testid="experiment-pass-mark" value={enough ?? ""} onChange={(event) => setNeeded(event.target.value === "" ? undefined : Number(event.target.value))}>
            <option value="">{checkCount === 2 ? "both checks pass" : `all ${checkCount} checks pass`}</option>
            {Array.from({ length: checkCount - 1 }, (_, index) => checkCount - 1 - index).map((count) => <option key={count} value={count}>{`at least ${count} of the ${checkCount} pass`}</option>)}
          </select>
        </label>
      )}
      <div className="sheet-actions">
        {busy
          ? <span className="quiet" role="status">Starting…</span>
          : <div className="refused-control"><button type="submit" className="button" data-variant="secondary" data-testid="experiment-start" {...refusedProps(refused)}>Run tests</button>
            <RefusedNote reason={refused} className="refused-line" /></div>}
      </div>
      {(problem ?? write.problem) !== undefined && <p className="form-problem" role="alert" data-testid="experiment-problem">{problem ?? write.problem}</p>}
    </form>
  );
}

/** A whole number from 1 to `most` typed in a field, or undefined. */
function wholeNumber(text: string, most: number): number | undefined {
  if (!/^\d+$/.test(text.trim())) return undefined;
  const value = Number(text.trim());
  return value >= 1 && value <= most ? value : undefined;
}

/** " 10 times: 30 runs", each of them paid like a message; the sum only where all tests run (`rows`), not one split of them. */
function timesWords(text: string, rows: number | undefined): string {
  const times = wholeNumber(text, STUDIO_EXPERIMENT_REPETITIONS_MAX);
  return times === undefined || times === 1 ? "" : ` ${times} times${rows === undefined ? "" : `: ${rows * times} runs`}`;
}

function atTheSameTime(text: string): string {
  const value = wholeNumber(text, STUDIO_EXPERIMENT_CONCURRENCY_MAX);
  return value === undefined || value === 1 ? "one after another" : `${value} at a time`;
}
