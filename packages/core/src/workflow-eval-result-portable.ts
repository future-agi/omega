/**
 * One portable shape for a workflow eval result.
 *
 * `omega workflow eval --json` printed a lossy display summary whose cases live
 * under `cases` with `judges`, while every consumer
 * (`workflow adapt-communication`, `workflow optimize`, `release create
 * --workflow-eval-result`) parses the canonical `WorkflowEvalSuiteResult` whose
 * cases live under `caseResults` with `judgeResults`. Piping one documented
 * command into the next therefore failed (OMEGA-QA-029).
 *
 * The canonical shape is `WorkflowEvalSuiteResult`. Producers emit it (see
 * {@link portableWorkflowEvalSuiteResult}); readers accept it, the display
 * summary, and the common response envelopes through
 * {@link parseWorkflowEvalSuiteResultPortable}.
 */
import type {
  WorkflowEvalCaseResult,
  WorkflowEvalJudgeResult,
  WorkflowEvalSuiteResult
} from "./workflow-evals.js";
import type { JsonObject, JsonValue } from "./types.js";
import type { AgentWorkflowRunOutput } from "./workflow.js";

/** Key under which producers emit the canonical result inside a larger response. */
export const WORKFLOW_EVAL_RESULT_RESPONSE_KEY = "result";

/**
 * The canonical, portable serialization of a workflow eval suite result.
 *
 * Emit this from any command that produces an eval result. It is exactly the
 * `WorkflowEvalSuiteResult` contract, so a reader can `JSON.parse` a file and
 * hand it straight to the next command.
 */
export function portableWorkflowEvalSuiteResult(result: WorkflowEvalSuiteResult): JsonObject {
  return JSON.parse(JSON.stringify(result)) as JsonObject;
}

/** True when `value` can be read as a workflow eval suite result. */
export function isWorkflowEvalSuiteResultLike(value: unknown): boolean {
  return tryParseWorkflowEvalSuiteResultPortable(value) !== undefined;
}

/**
 * Reads any portable workflow eval result form into the canonical shape.
 *
 * Accepts, in order:
 * - the canonical `WorkflowEvalSuiteResult` (`caseResults` + `judgeResults`);
 * - the display summary emitted by `omega workflow eval --json` (`cases` + `judges`);
 * - a response envelope wrapping either under `result`, `run.result`,
 *   `runRecord.result`, `workflowEvalResult` or `evalResult`.
 *
 * Throws a message naming the shapes it accepts when nothing matches.
 */
export function parseWorkflowEvalSuiteResultPortable(
  value: unknown,
  source?: string
): WorkflowEvalSuiteResult {
  const parsed = tryParseWorkflowEvalSuiteResultPortable(value);
  if (parsed === undefined) {
    const where = source === undefined ? "" : `: ${source}`;
    throw new Error(
      "Workflow eval result must be a WorkflowEvalSuiteResult (id, workflowId, caseResults), "
      + "the omega workflow eval --json summary (id, workflowId, cases), "
      + `or a response wrapping either under result, run.result or runRecord.result${where}`
    );
  }
  return parsed;
}

/** Non-throwing form of {@link parseWorkflowEvalSuiteResultPortable}. */
export function tryParseWorkflowEvalSuiteResultPortable(value: unknown): WorkflowEvalSuiteResult | undefined {
  for (const candidate of workflowEvalResultCandidates(value)) {
    const normalized = normalizeWorkflowEvalSuiteResult(candidate);
    if (normalized !== undefined) {
      return normalized;
    }
  }
  return undefined;
}

function workflowEvalResultCandidates(value: unknown): unknown[] {
  if (!isJsonObject(value)) {
    return [value];
  }
  const nested = [
    value[WORKFLOW_EVAL_RESULT_RESPONSE_KEY],
    value.workflowEvalResult,
    value.evalResult,
    isJsonObject(value.run) ? value.run.result : undefined,
    isJsonObject(value.runRecord) ? value.runRecord.result : undefined
  ].filter((item) => isJsonObject(item));
  // The envelope itself is tried last: `workflow eval --json` emits the summary
  // fields at the top level next to `provider`, `workflow` and `suite`.
  return [...nested, value];
}

function normalizeWorkflowEvalSuiteResult(value: unknown): WorkflowEvalSuiteResult | undefined {
  if (!isJsonObject(value) || typeof value.id !== "string" || typeof value.workflowId !== "string") {
    return undefined;
  }
  const cases = normalizeCaseResults(value);
  if (cases === undefined) {
    return undefined;
  }
  const passedCases = typeof value.passedCases === "number"
    ? value.passedCases
    : cases.filter((item) => item.passed).length;
  const failedCases = typeof value.failedCases === "number"
    ? value.failedCases
    : cases.length - passedCases;
  return {
    id: value.id,
    ...(typeof value.name === "string" ? { name: value.name } : {}),
    workflowId: value.workflowId,
    passed: typeof value.passed === "boolean" ? value.passed : failedCases === 0,
    score: typeof value.score === "number" ? value.score : 0,
    passedCases,
    failedCases,
    caseResults: cases,
    ...(isJsonObject(value.metadata) ? { metadata: value.metadata } : {})
  };
}

function normalizeCaseResults(value: JsonObject): WorkflowEvalCaseResult[] | undefined {
  const raw = Array.isArray(value.caseResults)
    ? value.caseResults
    : Array.isArray(value.cases)
      ? value.cases
      : undefined;
  if (raw === undefined) {
    return undefined;
  }
  return raw.filter(isJsonObject).map(normalizeCaseResult);
}

function normalizeCaseResult(value: JsonObject): WorkflowEvalCaseResult {
  const judges = Array.isArray(value.judgeResults)
    ? value.judgeResults
    : Array.isArray(value.judges)
      ? value.judges
      : [];
  const traceId = typeof value.traceId === "string" ? value.traceId : "";
  return {
    id: typeof value.id === "string" ? value.id : "",
    input: (value.input ?? null) as WorkflowEvalCaseResult["input"],
    passed: value.passed === true,
    score: typeof value.score === "number" ? value.score : 0,
    workflowRunId: typeof value.workflowRunId === "string" ? value.workflowRunId : "",
    traceId,
    traceIds: Array.isArray(value.traceIds)
      ? value.traceIds.filter((item): item is string => typeof item === "string")
      : traceId
        ? [traceId]
        : [],
    output: normalizeCaseOutput(value),
    judgeSpecs: Array.isArray(value.judgeSpecs)
      ? (value.judgeSpecs.filter(isJsonObject) as unknown as WorkflowEvalCaseResult["judgeSpecs"])
      : [],
    judgeResults: judges.filter(isJsonObject).map(normalizeJudgeResult),
    traceEvents: Array.isArray(value.traceEvents)
      ? (value.traceEvents.filter(isJsonObject) as unknown as WorkflowEvalCaseResult["traceEvents"])
      : [],
    ...(Array.isArray(value.tags)
      ? { tags: value.tags.filter((item): item is string => typeof item === "string") }
      : {}),
    ...(isJsonObject(value.metadata) ? { metadata: value.metadata } : {})
  };
}

/**
 * The canonical case carries the whole workflow run under `output`; the display
 * summary flattens it to a status, a superstep count and a rendered string.
 * Rebuild the minimal run so consumers that read `output.status`,
 * `output.steps` or `output.output` keep working on either shape.
 */
function normalizeCaseOutput(value: JsonObject): AgentWorkflowRunOutput {
  if (isJsonObject(value.output) && Array.isArray(value.output.steps)) {
    return value.output as unknown as AgentWorkflowRunOutput;
  }
  return {
    id: typeof value.workflowRunId === "string" ? value.workflowRunId : "",
    workflowId: "",
    traceId: typeof value.traceId === "string" ? value.traceId : "",
    status: normalizeRunStatus(value.status),
    supersteps: typeof value.supersteps === "number" ? value.supersteps : 0,
    startedAt: "",
    endedAt: "",
    output: (value.output ?? null) as JsonValue,
    steps: [],
    checkpoints: []
  } as unknown as AgentWorkflowRunOutput;
}

function normalizeRunStatus(value: unknown): AgentWorkflowRunOutput["status"] {
  return value === "succeeded" || value === "failed" || value === "refused" || value === "waiting"
    ? value
    : "succeeded";
}

function normalizeJudgeResult(value: JsonObject): WorkflowEvalJudgeResult {
  return {
    id: typeof value.id === "string" ? value.id : "",
    kind: (typeof value.kind === "string" ? value.kind : "output.contains") as WorkflowEvalJudgeResult["kind"],
    passed: value.passed === true,
    score: typeof value.score === "number" ? value.score : 0,
    weight: typeof value.weight === "number" ? value.weight : 1,
    required: value.required !== false,
    reason: typeof value.reason === "string" ? value.reason : "",
    ...(isJsonObject(value.metadata) ? { metadata: value.metadata } : {})
  };
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
