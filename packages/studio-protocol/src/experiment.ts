// Local experiments (OD4): one concern, the shapes. An experiment runs one entry on every row of a dataset
// under one run preset (dataset × preset), in the background, one row after another. Each row becomes a
// real Studio run of the entry, whose input is the row's input and whose metadata carries the tag
// `studioExperiment`, so every result links to a stored run. Each run is then scored by the evaluators: the
// deterministic judges of Omega's own workflow evals (`@omega/core` workflow-evals) that read the run
// itself, never a model and never a trace. Nothing leaves the machine and no account is involved.
//
// Browser-safe: types, parsers and pure helpers only.

import { refuseProviderFileId } from "./provider-file-id.js";
import { refuseMcpServers } from "./mcp-refusal.js";
import { parseStudioDatasetName, parseStudioDatasetSplit, parseStudioDatasetVersion } from "./dataset.js";
import { StudioProtocolError } from "./errors.js";
import { parseStudioEvaluatorName } from "./evaluator-registry.js";
import { isJsonObject, type JsonObject, type JsonValue } from "./json.js";
import { parseStudioPresetRef, type StudioPresetRef, type StudioRunPreset } from "./presets.js";

export const STUDIO_EXPERIMENTS_PROTOCOL = "studio-experiments/1";
/** The run metadata key an experiment's run carries (server-written): which experiment and row it is. */
export const STUDIO_EXPERIMENT_METADATA_KEY = "studioExperiment";
/** The most rows one experiment runs. */
export const STUDIO_EXPERIMENT_ROW_LIMIT = 500;
/** The most runs one experiment keeps results for: rows times repetitions. */
export const STUDIO_EXPERIMENT_RUN_LIMIT = 2000;
/** The most rows an experiment runs at once (`concurrency`). */
export const STUDIO_EXPERIMENT_CONCURRENCY_MAX = 16;
/** The most times an experiment runs each row (`repetitions`). */
export const STUDIO_EXPERIMENT_REPETITIONS_MAX = 10;
/** The largest run output (UTF-8 bytes of its JSON) a result keeps; a larger one is read from its run. */
export const STUDIO_EXPERIMENT_OUTPUT_MAX_BYTES = 65_536;
/**
 * The judges that can score against a row's reference output (`usesReference`): those whose expected value is
 * text, which the row's reference then gives (`params.text`), read as text the way core reads a run's output.
 */
export const STUDIO_EXPERIMENT_REFERENCE_KINDS = ["output.exact", "output.contains"] as const;

/**
 * The workflow eval judges an experiment may score with: the deterministic ones that read only the run
 * (its output, status, steps and agents). Judges that read a trace are left out: Studio keeps no trace.
 */
export const STUDIO_EXPERIMENT_JUDGE_KINDS = [
  "output.contains", "output.exact", "output.regex", "workflow.status", "workflow.no_failed_steps", "workflow.node.completed",
  "workflow.node.sequence", "workflow.agent.called", "workflow.agent.sequence", "workflow.tool.called", "workflow.max_supersteps",
  "workflow.max_duration_ms"
] as const;
export type StudioExperimentJudgeKind = (typeof STUDIO_EXPERIMENT_JUDGE_KINDS)[number];

/** One evaluator: a workflow eval judge spec (`WorkflowEvalJudgeSpec`) of an allowed kind. */
export interface StudioExperimentEvaluator {
  /** The judge's id in results; default its kind. */
  readonly id?: string;
  readonly kind: StudioExperimentJudgeKind;
  /** Weight in a row's weighted-average score (default 1). */
  readonly weight?: number;
  /** Score at or above which the judge passes (default 1). */
  readonly threshold?: number;
  /** A row fails when this judge fails (default true). */
  readonly required?: boolean;
  /** The judge's settings, as workflow evals define them per kind. */
  readonly params?: JsonObject;
  /**
   * Scores against each dataset row's reference output (output.exact and output.contains only): the row's
   * reference is the expected text, so params gives none. A row with no reference is not scored.
   */
  readonly usesReference?: boolean;
  /** Server-written registry provenance; never accepted from an experiment request. */
  readonly source?: { readonly name: string; readonly version: number };
}

/** A registry judge, resolved and pinned when the experiment starts. */
export interface StudioExperimentEvaluatorRef { readonly ref: string }

/** The evaluator an experiment uses when it names none: the run succeeded. */
export const STUDIO_EXPERIMENT_DEFAULT_EVALUATORS: readonly StudioExperimentEvaluator[] = [{ kind: "workflow.status", params: { status: "succeeded" } }];

/** `POST /studio/v1/experiments`. */
export interface StudioExperimentCreateRequest {
  readonly dataset: string;
  /** Optional dataset version number to pin the experiment to; absent pins the current version at run start. */
  readonly datasetVersion?: number;
  readonly entry: string;
  /** A run preset of the entry; null runs it as written; absent uses the entry's default preset. */
  readonly preset?: StudioPresetRef | null;
  readonly evaluators?: readonly (StudioExperimentEvaluator | StudioExperimentEvaluatorRef)[];
  /** A short name; default the dataset and preset. */
  readonly name?: string;
  /** How many runs go at once, 1 to 16 (default 1: one after another). */
  readonly concurrency?: number;
  /** How many times each row runs, 1 to 10 (default 1). */
  readonly repetitions?: number;
  /** Runs only the rows of this split. */
  readonly split?: string;
  /**
   * The part of its score a row needs to pass, above 0 and at most 1 (default 1: every check is met in full). Below 1 a judge is
   * required only when it says `required: true`.
   */
  readonly passMark?: number;
}

/** `running` while rows remain; `completed` once every row has run; `interrupted` when Studio stopped first; `cancelled` when cancelled by a caller. */
export type StudioExperimentStatus = "running" | "completed" | "interrupted" | "cancelled";
/**
 * `scored` once its run ended and was scored; `failed` when no run could be started or read. `waiting` while
 * the row's run has stopped for a person (an approval or an answer): it is scored once someone answers it
 * and it ends (cancelled meanwhile, the row fails unscored), and the rows after it wait (they run in order).
 */
export type StudioExperimentResultStatus = "pending" | "running" | "waiting" | "scored" | "failed";

export interface StudioExperimentJudgeScore {
  readonly id: string;
  readonly kind: StudioExperimentJudgeKind;
  readonly score: number;
  readonly passed: boolean;
  readonly required: boolean;
  readonly weight: number;
  readonly reason: string;
}

/** One row's result: the run it became and its score. */
export interface StudioExperimentResult {
  /** Its place in the experiment's results: rows in order, each one's repetitions together. */
  readonly index: number;
  readonly rowId: string;
  /** Which run of its row this is, from 1; absent on an experiment made before repetitions (it ran each row once). */
  readonly repetition?: number;
  readonly status: StudioExperimentResultStatus;
  /** The stored run of this row, once it started. */
  readonly runId: string | null;
  /** That run's own status, once it ended (or `waiting` / `paused` while it waits for a person). */
  readonly runStatus: string | null;
  /** The weighted average of the judges' scores, once scored. */
  readonly score: number | null;
  /** Every required judge passed and the score reached the experiment's pass mark (1 when it names none). */
  readonly passed: boolean | null;
  readonly judges: readonly StudioExperimentJudgeScore[];
  readonly error: string | null;
  /** The row's reference output when the experiment started; absent when the row has none. */
  readonly reference?: JsonValue;
  /** The run's output once it ended; absent before, or when its JSON is over `STUDIO_EXPERIMENT_OUTPUT_MAX_BYTES`. */
  readonly output?: JsonValue;
  /**
   * Why a row whose run ended was not scored: `no_reference`, an evaluator scores against the reference and the row
   * has none. Such a row reads `failed` with no score, and the experiment goes on.
   */
  readonly notScored?: "no_reference";
}

/** One row's repetitions together: each one's score (null: not scored) in order, their mean, and how many passed. */
export interface StudioExperimentRowGroup {
  readonly rowId: string;
  /** The row's place among the rows run (0 for the first). */
  readonly index: number;
  readonly scores: readonly (number | null)[];
  /** The mean of the scored repetitions; null when none was scored. */
  readonly mean: number | null;
  readonly passed: number;
}

export interface StudioExperimentSummary {
  readonly protocol: typeof STUDIO_EXPERIMENTS_PROTOCOL;
  readonly id: string;
  readonly name: string;
  readonly dataset: string;
  /** Immutable dataset version number pinned when the experiment started; absent on older records. */
  readonly datasetVersion?: number;
  readonly entryId: string;
  /** The preset every row ran with (pinned to one version), or null for the entry as written. */
  readonly preset: StudioRunPreset | null;
  readonly status: StudioExperimentStatus;
  /** Runs to make: the rows times their repetitions. */
  readonly total: number;
  /** The most runs that went at once; absent: 1. */
  readonly concurrency?: number;
  /** How many times each row ran; absent: once. */
  readonly repetitions?: number;
  /** The split the rows were taken from; absent: every row. */
  readonly split?: string;
  /** The part of its score a row needed to pass; absent: all of it. */
  readonly passMark?: number;
  /** Runs that have ended (scored or failed). */
  readonly done: number;
  readonly scored: number;
  readonly passed: number;
  /** The mean of the scored rows' scores; null before the first. */
  readonly score: number | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly endedAt: string | null;
  /** Why it stopped early, in words. */
  readonly problem: string | null;
}

/** `GET /studio/v1/experiments/{experimentId}`. */
export interface StudioExperiment extends StudioExperimentSummary {
  readonly evaluators: readonly StudioExperimentEvaluator[];
  readonly results: readonly StudioExperimentResult[];
  /** The results grouped by row, in row order, each with its repetitions' scores and their mean (derived from `results`). */
  readonly rows?: readonly StudioExperimentRowGroup[];
}

/** `GET /studio/v1/experiments`, newest first. */
export interface StudioExperimentList {
  readonly protocol: typeof STUDIO_EXPERIMENTS_PROTOCOL;
  readonly experiments: readonly StudioExperimentSummary[];
}

/** `DELETE /studio/v1/experiments/{experimentId}`. */
export interface StudioExperimentDeleted {
  readonly protocol: typeof STUDIO_EXPERIMENTS_PROTOCOL;
  readonly experimentId: string;
  readonly deleted: true;
}

/** `metadata.studioExperiment` of an experiment's run. */
export interface StudioExperimentRunTag {
  readonly id: string;
  readonly dataset: string;
  readonly rowId: string;
  /** The result's index (rows in order, a row's repetitions together). */
  readonly index: number;
  /** Which run of the row this is, from 1; absent: the only one. */
  readonly repetition?: number;
}

const REQUEST_KEYS = ["dataset", "datasetVersion", "entry", "preset", "evaluators", "name", "concurrency", "repetitions", "split", "passMark"];
const EVALUATOR_KEYS = ["id", "kind", "weight", "threshold", "required", "params", "usesReference"];
const NAME_LIMIT = 120;

/** `POST /experiments`: shape only (what the entry, dataset and preset allow is the server's check). */
export function parseStudioExperimentCreate(value: unknown): StudioExperimentCreateRequest {
  refuseProviderFileId(value);
  refuseMcpServers(value);
  if (!isJsonObject(value)) throw badRequest("An experiment request must be a JSON object");
  const extra = Object.keys(value).filter((key) => !REQUEST_KEYS.includes(key));
  if (extra.length > 0) throw badRequest(`An experiment request takes only ${REQUEST_KEYS.join(", ")}, not ${extra.join(", ")}`, { field: extra[0] });
  const dataset = parseStudioDatasetName(value.dataset, "dataset");
  const datasetVersion = Object.hasOwn(value, "datasetVersion") && value.datasetVersion !== undefined
    ? parseStudioDatasetVersion(value.datasetVersion, "datasetVersion")
    : undefined;
  if (typeof value.entry !== "string" || value.entry === "") throw badRequest("entry must name the entry to run", { field: "entry" });
  if (value.name !== undefined && (typeof value.name !== "string" || value.name.trim() === "" || value.name.length > NAME_LIMIT)) {
    throw badRequest(`name must be text of 1 to ${NAME_LIMIT} characters`, { field: "name" });
  }
  const control = (field: "concurrency" | "repetitions", most: number): number | undefined => {
    if (!Object.hasOwn(value, field)) return undefined;
    const given = value[field];
    if (typeof given !== "number" || !Number.isSafeInteger(given) || given < 1 || given > most) {
      throw badRequest(`${field} must be a whole number from 1 to ${most}`, { field });
    }
    return given;
  };
  const concurrency = control("concurrency", STUDIO_EXPERIMENT_CONCURRENCY_MAX);
  const repetitions = control("repetitions", STUDIO_EXPERIMENT_REPETITIONS_MAX);
  const split = Object.hasOwn(value, "split") ? parseStudioDatasetSplit(value.split) : undefined;
  const passMark = Object.hasOwn(value, "passMark") ? value.passMark : undefined;
  if (passMark !== undefined && !(typeof passMark === "number" && passMark > 0 && passMark <= 1)) {
    throw badRequest("passMark must be a number above 0 and at most 1", { field: "passMark" });
  }
  const preset = parseStudioPresetRef(value.preset, "preset");
  const evaluatorInput = Object.hasOwn(value, "evaluators") ? value.evaluators : undefined;
  const evaluators = evaluatorInput === undefined ? undefined : parseEvaluators(evaluatorInput, "request");
  return {
    dataset, ...(datasetVersion === undefined ? {} : { datasetVersion }), entry: value.entry, ...(preset === undefined ? {} : { preset }), ...(evaluators === undefined ? {} : { evaluators }),
    ...(typeof value.name === "string" ? { name: value.name.trim() } : {}),
    ...(concurrency === undefined ? {} : { concurrency }), ...(repetitions === undefined ? {} : { repetitions }), ...(split === undefined ? {} : { split }), ...(passMark === undefined ? {} : { passMark })
  };
}

/** Results grouped by row (in the order the rows first appear), each with its repetitions' scores, their mean and how many passed. */
export function studioExperimentRowGroups(results: readonly StudioExperimentResult[]): StudioExperimentRowGroup[] {
  const groups = new Map<string, StudioExperimentResult[]>();
  for (const result of results) groups.set(result.rowId, [...(groups.get(result.rowId) ?? []), result]);
  return [...groups.entries()].map(([rowId, items], index) => {
    const ordered = [...items].sort((a, b) => (a.repetition ?? 1) - (b.repetition ?? 1) || a.index - b.index);
    const scored = ordered.filter((item) => item.status === "scored" && item.score !== null);
    return {
      rowId, index, scores: ordered.map((item) => (item.status === "scored" ? item.score : null)),
      mean: scored.length === 0 ? null : scored.reduce((sum, item) => sum + (item.score ?? 0), 0) / scored.length,
      passed: ordered.filter((item) => item.status === "scored" && item.passed === true).length
    };
  });
}

/** An experiment's run tag from run metadata, or undefined when the run is not one. */
export function studioExperimentTagOf(metadata: unknown): StudioExperimentRunTag | undefined {
  if (!isJsonObject(metadata)) return undefined;
  const tag = metadata[STUDIO_EXPERIMENT_METADATA_KEY];
  if (!isJsonObject(tag) || typeof tag.id !== "string" || typeof tag.dataset !== "string" || typeof tag.rowId !== "string") return undefined;
  if (typeof tag.index !== "number") return undefined;
  return {
    id: tag.id, dataset: tag.dataset, rowId: tag.rowId, index: tag.index,
    ...(typeof tag.repetition === "number" ? { repetition: tag.repetition } : {})
  };
}

/** "2 of 3": how far an experiment is. */
export function studioExperimentProgress(experiment: Pick<StudioExperimentSummary, "done" | "total">): string {
  return `${experiment.done} of ${experiment.total}`;
}

/** An invalid evaluator or one the entry, dataset or preset cannot take: 422 with the path. */
export function invalidExperiment(path: string, message: string): StudioProtocolError {
  return new StudioProtocolError("invalid_experiment", `${path}: ${message}`, 422, { path });
}

const evaluatorRefExec = RegExp.prototype.exec.bind(/^([^@]+)(?:@([1-9][0-9]*))?(?![\s\S])/);
function evaluatorName(value: unknown, path: string): string {
  try { return parseStudioEvaluatorName(value, path); }
  catch { throw invalidExperiment(path, "must name a registry evaluator (1 to 40 lowercase letters, digits or hyphens, starting with a letter)"); }
}
function evaluatorVersion(value: unknown, path: string): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) throw invalidExperiment(path, "must be a positive safe integer version");
}

export { parseEvaluators as parseStudioExperimentEvaluators };
// The default remains strict for registry judge requests; only resolved responses may carry source.
function parseEvaluators(value: unknown, mode?: "resolved"): StudioExperimentEvaluator[];
function parseEvaluators(value: unknown, mode: "request"): (StudioExperimentEvaluator | StudioExperimentEvaluatorRef)[];
function parseEvaluators(value: unknown, mode?: "request" | "resolved"): (StudioExperimentEvaluator | StudioExperimentEvaluatorRef)[] {
  refuseProviderFileId(value);
  if (!Array.isArray(value) || value.length === 0 || value.length > 20) throw invalidExperiment("$.evaluators", "must list 1 to 20 evaluators");
  const ids = new Set<string>();
  return value.map((item, index) => {
    const path = `$.evaluators[${index}]`;
    if (!isJsonObject(item)) throw invalidExperiment(path, "must be a judge spec { kind, params?, weight?, threshold?, required?, id? }");
    if (mode === "request" && Object.hasOwn(item, "ref")) {
      const extra = Object.keys(item).find((key) => key !== "ref");
      if (extra !== undefined) throw invalidExperiment(`${path}.${extra}`, "a reference takes only ref, not judge fields");
      const ref = item.ref;
      const match = typeof ref === "string" ? evaluatorRefExec(ref) : null;
      if (match === null) throw invalidExperiment(`${path}.ref`, "must be a registry name or name@version");
      evaluatorName(match[1], `${path}.ref`);
      if (match[2] !== undefined) evaluatorVersion(Number(match[2]), `${path}.ref`);
      return { ref: ref as string };
    }
    const extra = Object.keys(item).find((key) => !EVALUATOR_KEYS.includes(key) && !(mode === "resolved" && key === "source"));
    if (extra !== undefined) throw invalidExperiment(`${path}.${extra}`, `is not an evaluator field (${EVALUATOR_KEYS.join(", ")})`);
    if (mode === "resolved" && Object.hasOwn(item, "source")) {
      const source = item.source;
      if (!isJsonObject(source)) throw invalidExperiment(`${path}.source`, "must be registry provenance { name, version }");
      const extra = Object.keys(source).find((key) => key !== "name" && key !== "version");
      if (extra !== undefined) throw invalidExperiment(`${path}.source.${extra}`, "is not a provenance field");
      evaluatorName(Object.hasOwn(source, "name") ? source.name : undefined, `${path}.source.name`);
      evaluatorVersion(Object.hasOwn(source, "version") ? source.version : undefined, `${path}.source.version`);
    }
    if (!(STUDIO_EXPERIMENT_JUDGE_KINDS as readonly unknown[]).includes(item.kind)) {
      throw invalidExperiment(`${path}.kind`, `must be a deterministic judge that reads the run: ${STUDIO_EXPERIMENT_JUDGE_KINDS.join(", ")}`);
    }
    if (item.id !== undefined && (typeof item.id !== "string" || item.id.trim() === "" || item.id.length > NAME_LIMIT)) {
      throw invalidExperiment(`${path}.id`, "must be a short id");
    }
    const id = typeof item.id === "string" ? item.id : String(item.kind);
    if (ids.has(id)) throw invalidExperiment(`${path}.id`, `${JSON.stringify(id)} is used twice; give each judge of one kind its own id`);
    ids.add(id);
    if (item.weight !== undefined && !(typeof item.weight === "number" && item.weight >= 0)) {
      throw invalidExperiment(`${path}.weight`, "must be a number of at least 0");
    }
    if (item.threshold !== undefined && !(typeof item.threshold === "number" && item.threshold >= 0 && item.threshold <= 1)) {
      throw invalidExperiment(`${path}.threshold`, "must be a number from 0 to 1");
    }
    if (item.required !== undefined && typeof item.required !== "boolean") throw invalidExperiment(`${path}.required`, "must be true or false");
    if (item.params !== undefined && !isJsonObject(item.params)) throw invalidExperiment(`${path}.params`, "must be a JSON object");
    if (Object.hasOwn(item, "usesReference")) {
      const uses = item.usesReference;
      if (typeof uses !== "boolean") throw invalidExperiment(`${path}.usesReference`, "must be true or false");
      if (uses && !(STUDIO_EXPERIMENT_REFERENCE_KINDS as readonly unknown[]).includes(item.kind)) {
        throw invalidExperiment(`${path}.usesReference`, `only ${STUDIO_EXPERIMENT_REFERENCE_KINDS.join(" and ")} compare with a row's reference output`);
      }
      const params = item.params;
      const own = uses && isJsonObject(params) ? REFERENCE_TEXT_PARAMS.find((key) => Object.hasOwn(params, key)) : undefined;
      if (own !== undefined) throw invalidExperiment(`${path}.params.${own}`, "the row's reference output is the expected text; leave it out of params");
    }
    return item as unknown as StudioExperimentEvaluator;
  });
}

/** The params a reference check takes from the row instead. */
const REFERENCE_TEXT_PARAMS = ["text", "all", "any"];

/** The evaluator scores against each row's reference output (an own `usesReference: true`). */
export function studioEvaluatorUsesReference(evaluator: StudioExperimentEvaluator): boolean {
  return Object.hasOwn(evaluator, "usesReference") && evaluator.usesReference === true;
}

/**
 * A reference output as the text a reference check expects, read as core reads a run's output: a string as it is,
 * a list as its text parts (others as JSON) one per line, anything else as JSON.
 */
export function studioReferenceText(value: JsonValue): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.map((part) => (isJsonObject(part) && part.type === "text" && typeof part.text === "string" ? part.text : JSON.stringify(part))).join("\n");
  }
  return JSON.stringify(value);
}

const badRequest = (message: string, details?: Record<string, unknown>) => new StudioProtocolError("invalid_request", message, 400, details);
