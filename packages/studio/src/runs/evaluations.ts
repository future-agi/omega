import { createHash } from "node:crypto";
import { createId, type JsonValue } from "@omega/core";
import { invalidExperiment, parseStudioExperimentEvaluators, parseStudioRunEvaluationRequest, refuseReferenceChecks, STUDIO_RUN_EVALUATIONS_PROTOCOL, StudioEvaluatorError, StudioProtocolError, type StudioExperimentEvaluator, type StudioExperimentEvaluatorRef, type StudioRunEvaluation } from "@omega/studio-protocol";
import { runRow, type StudioRunRow } from "./run-row.js";
import { studioEvaluators } from "../evaluators/store.js";
import { checkEvaluators, experimentSuite, scoreRun } from "../experiments/evaluators.js";
import { parseJsonBody, readBody } from "../http/body.js";
import { runIdOf } from "../routes/runs.js";
import { idempotencyFingerprint, idempotencyKeyOf } from "../threads/idempotency.js";
import { studioThreadScope } from "../threads/thread-stamp.js";
import type { StudioRoute, StudioRouteContext, StudioServerState } from "../routes/route.js";
import { keyReused, runEvaluationStore } from "./evaluations-store.js";

function resolve(
  state: StudioServerState,
  requested: readonly (StudioExperimentEvaluator | StudioExperimentEvaluatorRef)[],
  scope?: Readonly<Record<string, string>>
): StudioExperimentEvaluator[] {
  return parseStudioExperimentEvaluators(requested.map((item, index) => {
    if (!Object.hasOwn(item, "ref")) return item;
    const [name, version] = (item as StudioExperimentEvaluatorRef).ref.split("@");
    try {
      const entry = studioEvaluators(state.devStore).get(name!, version === undefined ? undefined : Number(version), scope);
      const id = Object.hasOwn(entry.judge, "id") ? entry.judge.id ?? entry.name : entry.name;
      return { ...entry.judge, id, source: { name: entry.name, version: entry.version } };
    } catch (error) {
      if (error instanceof StudioEvaluatorError && (error.code === "evaluator_not_found" || error.code === "version_not_found")) throw invalidExperiment(`$.evaluators[${index}].ref`, `${error.code}: ${error.message}`);
      throw error;
    }
  }), "resolved");
}
export async function existing(context: StudioRouteContext) {
  const runId = runIdOf(context), store = context.state.devStore, registry = context.state.reads.registry;
  for (;;) {
    // As readStudioRun: re-read when the run's lifecycle changes during the read, so a superseded record is never scored.
    const observation = registry.observeRead(runId);
    let stored: Awaited<ReturnType<typeof store.runs.get>>;
    let indexed: StudioRunRow | undefined;
    // The index read is awaited too (run store seam), so it sits inside the observed read like the record's.
    try { stored = await store.runs.get(runId); indexed = await runRow(store.runStore.index, runId); } finally { observation.close(); }
    if (observation.changed) continue;
    const active = registry.active.has(runId);
    if (stored === undefined && indexed === undefined && !active) throw new StudioProtocolError("not_found", `run ${runId} was not found`, 404);
    return { runId, store, stored, indexed, active };
  }
}
/**
 * A keyed evaluation is stored under an id taken from its key, so running it again (a retry after the server that began it
 * stopped before its answer was stored) finds that evaluation instead of making a second. Scoring a terminal run is a pure
 * function of its stored output, so the second run would score what the first did; the only thing it could add is a second
 * record, which the id prevents.
 */
const evaluationIdOf = (context: StudioRouteContext): string => {
  const key = idempotencyKeyOf(context.req.headers);
  return key === undefined ? createId("evaluation") : `evaluation_${createHash("sha256").update(key).digest("hex").slice(0, 32)}`;
};
/** What an evaluation's request comes to: the evaluators it asked for, as resolved. */
const requestOf = (evaluators: readonly StudioExperimentEvaluator[]): string => idempotencyFingerprint("POST", "evaluators", evaluators as unknown as JsonValue);
const terminal = (status: string | undefined) => ["succeeded", "failed", "refused", "cancelled"].includes(status ?? "");
async function evaluate(context: StudioRouteContext): Promise<void> {
  const request = parseStudioRunEvaluationRequest(parseJsonBody(await readBody(context.req, context.state.maxBodyBytes)));
  const { runId, store, stored, indexed, active } = await existing(context);
  const id = evaluationIdOf(context);
  // The request is checked first, as for every keyed write: the key names one request, and another one is refused (422), never answered
  // with, nor stored over, the evaluation the first one left.
  const evaluators = refuseReferenceChecks(resolve(context.state, request.evaluators, studioThreadScope(context)));
  // The evaluation a first attempt with this key stored before its answer was: that is the answer.
  const evaluations = runEvaluationStore(store), kept = await evaluations.get(runId, id);
  if (kept !== undefined) {
    if (requestOf(kept.evaluators) !== requestOf(evaluators)) throw keyReused();
    context.reply.json(201, kept);
    return;
  }
  const conflict = (code: "run_not_terminal" | "run_not_scorable", message: string) => context.reply.json(409, { error: { code, message } });
  // The scored record itself must be terminal too: a stale nonterminal snapshot never stands in for the ended run.
  if (active || !terminal(indexed?.status ?? stored?.status) || (stored !== undefined && !terminal(stored.status))) return conflict("run_not_terminal", "The run must be terminal before evaluation.");
  // The link is read from the run store (Postgres with a URL), where a run another server started is linked.
  const link = await store.records.threads.linkOf(runId), execution = link === undefined || link.entryId === null ? undefined : context.state.executions.get(link.entryId);
  if (execution === undefined) return conflict("run_not_scorable", "The run's workflow is unavailable.");
  if (indexed === undefined || stored === undefined || stored.run === undefined || stored.run === null) return conflict("run_not_scorable", "The stored run output or run index is unavailable.");
  if (!Object.hasOwn(stored.run, "output") || !Array.isArray(stored.run.steps) || !Array.isArray(stored.run.checkpoints)) return conflict("run_not_scorable", "The stored run lacks output, steps or checkpoints.");
  const judges = evaluators.map((evaluator) => { const judge = { ...evaluator }; delete judge.source; return judge; });
  const workflow = execution.fixture.workflow;
  const suite = experimentSuite(id, [{ id: runId, input: null, output: null, source: null, createdAt: null }], judges);
  await checkEvaluators(judges, workflow);
  let scored: Awaited<ReturnType<typeof scoreRun>>;
  try { scored = await scoreRun(suite, workflow, stored.run); }
  catch (error) { return conflict("run_not_scorable", `The stored run cannot be scored: ${error instanceof Error ? error.message : String(error)}`); }
  const evaluation: StudioRunEvaluation = { protocol: STUDIO_RUN_EVALUATIONS_PROTOCOL, id, runId, evaluators, ...scored, createdAt: new Date().toISOString() };
  context.reply.json(201, await evaluations.saveOnce(evaluation, context.writeReservation));
}
async function list(context: StudioRouteContext): Promise<void> {
  const { runId, store } = await existing(context);
  context.reply.json(200, { protocol: STUDIO_RUN_EVALUATIONS_PROTOCOL, evaluations: await runEvaluationStore(store).list(runId) });
}
// The server applies withStudioWriteReceipts to this write with the rest of its route table.
export const runEvaluationRoutes: readonly StudioRoute[] = [
  { method: "POST", path: "/studio/v1/runs/{runId}/evaluations", group: "api", operationId: "evaluateRun", handle: evaluate },
  { method: "GET", path: "/studio/v1/runs/{runId}/evaluations", group: "api", operationId: "listRunEvaluations", handle: list }
];
