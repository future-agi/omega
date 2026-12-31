// Verdicts: what a promotion decision found when it compared a candidate's run with a baseline's. The decision itself stays in
// core's promotion ledger, which knows candidates and no runs; recordStudioVerdict keeps the comparison beside the two runs.
import type { PromotionDecision } from "@omega/core";
import {
  parseStudioVerdict,
  StudioProtocolError,
  type StudioVerdict,
} from "@omega/studio-protocol";
import { decodePathSegment } from "../http/body.js";
import type { StudioRoute, StudioRouteContext } from "../routes/route.js";
import type { StudioDevStore } from "../store/dev-store.js";
import { textStart } from "../whole-text.js";

/** The most characters of a decision's reason that a verdict shows. */
const REASON_CHARS = 500;

/** What {@link recordStudioVerdict} stores: a decision with a `candidateVerdict`, and the two runs it compared. */
export interface StudioVerdictInput {
  readonly decision: PromotionDecision;
  /** The stored run whose score is the candidate's. */
  readonly candidateRunId: string;
  /** The stored run whose score is the baseline's. */
  readonly baselineRunId: string;
  /** What the scores measure, for example `accuracy`. */
  readonly metric?: string;
}

const invalid = (message: string) => new StudioProtocolError("invalid_request", message, 400);
/** A read makes no table: a store without one has no verdict yet. */
const stored = (store: StudioDevStore) =>
  !store.runStoreExternal &&
  store.sqlite
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'studio_verdicts'")
    .get() !== undefined;

/**
 * Stores why a promotion decision promoted or rejected a candidate, beside the two runs it compared: `GET /studio/v1/verdicts/{verdictId}`
 * then answers it under the decision's id, and the candidate's run record names it as `promotionDecisionId`. The same decision is stored
 * once. Throws for a decision that neither promoted nor rejected, one without a `candidateVerdict`, a run this store does not hold, and
 * on a store that keeps its runs at a run store URL.
 */
export function recordStudioVerdict(
  store: StudioDevStore,
  input: StudioVerdictInput,
): StudioVerdict {
  if (store.runStoreExternal)
    throw new StudioProtocolError(
      "storage_unavailable",
      "Verdicts are not yet stored with --run-store-url",
      501,
    );
  const { decision, candidateRunId, baselineRunId, metric } = input;
  if (decision.decision !== "promote" && decision.decision !== "reject")
    throw invalid(
      `Decision ${decision.id} is ${decision.decision}: only a promote or a reject has a verdict`,
    );
  const compared = Object.hasOwn(decision, "candidateVerdict")
    ? decision.candidateVerdict
    : undefined;
  if (compared === undefined)
    throw invalid(
      `Decision ${decision.id} has no candidateVerdict, so there is no comparison to store`,
    );
  if (candidateRunId === baselineRunId)
    throw invalid(`Run ${candidateRunId} cannot be compared with itself`);
  const verdict = parseStudioVerdict({
    verdictId: decision.id,
    candidateRunId,
    baselineRunId,
    ...(metric === undefined ? {} : { metric }),
    candidateScore: compared.score,
    baselineScore: compared.baseline.score,
    bar: compared.bar,
    decision: decision.decision === "promote" ? "promoted" : "rejected",
    reason: textStart(decision.reason, REASON_CHARS),
  });
  const db = store.sqlite;
  for (const runId of [candidateRunId, baselineRunId]) {
    if (db.prepare("SELECT 1 FROM studio_runs WHERE id = ?").get(runId) === undefined)
      throw new StudioProtocolError("not_found", `run ${runId} was not found`, 404);
  }
  // Both keys: a verdict says as much about the baseline's run as about the candidate's, so it goes with either.
  db.prepare(
    "CREATE TABLE IF NOT EXISTS studio_verdicts(id TEXT PRIMARY KEY, candidate_run_id TEXT NOT NULL REFERENCES studio_runs(id) ON DELETE CASCADE, baseline_run_id TEXT NOT NULL REFERENCES studio_runs(id) ON DELETE CASCADE, verdict_json TEXT NOT NULL)",
  ).run();
  db.prepare(
    "CREATE INDEX IF NOT EXISTS studio_verdicts_by_candidate ON studio_verdicts(candidate_run_id)",
  ).run();
  db.prepare(
    "CREATE INDEX IF NOT EXISTS studio_verdicts_by_baseline ON studio_verdicts(baseline_run_id)",
  ).run();
  const json = JSON.stringify(verdict);
  db.prepare(
    "INSERT OR IGNORE INTO studio_verdicts(id, candidate_run_id, baseline_run_id, verdict_json) VALUES (?, ?, ?, ?)",
  ).run(verdict.verdictId, candidateRunId, baselineRunId, json);
  if (JSON.stringify(readStudioVerdict(store, verdict.verdictId)) !== json)
    throw new StudioProtocolError(
      "conflict",
      `Another comparison is already stored for decision ${verdict.verdictId}`,
      409,
    );
  return verdict;
}

/** The verdict stored under a promotion decision's id, or undefined. It does not check who asks: the caller decides whether both runs may be read. */
export function readStudioVerdict(
  store: StudioDevStore,
  verdictId: string,
): StudioVerdict | undefined {
  const row = stored(store)
    ? store.sqlite.prepare("SELECT verdict_json FROM studio_verdicts WHERE id = ?").get(verdictId)
    : undefined;
  return row === undefined
    ? undefined
    : parseStudioVerdict(
        JSON.parse(String(Object.hasOwn(row, "verdict_json") ? row.verdict_json : "null")),
      );
}

/** The newest promotion decision that compared this run as its candidate. */
export function verdictIdOfRun(store: StudioDevStore, runId: string): string | undefined {
  const row = stored(store)
    ? store.sqlite
        .prepare(
          "SELECT id FROM studio_verdicts WHERE candidate_run_id = ? ORDER BY rowid DESC LIMIT 1",
        )
        .get(runId)
    : undefined;
  return row !== undefined && Object.hasOwn(row, "id") && typeof row.id === "string"
    ? row.id
    : undefined;
}

/** Under omega serve the front has already decided that the caller may read both runs (agent-server auth/thread-resources.ts). */
async function getVerdict(context: StudioRouteContext): Promise<void> {
  const verdict = readStudioVerdict(
    context.state.devStore,
    decodePathSegment(context.params.verdictId ?? "", "verdict id"),
  );
  if (verdict === undefined) throw new StudioProtocolError("not_found", "Not found", 404);
  context.reply.json(200, verdict);
}

export const verdictRoutes: readonly StudioRoute[] = [
  {
    method: "GET",
    path: "/studio/v1/verdicts/{verdictId}",
    group: "api",
    operationId: "getVerdict",
    handle: getVerdict,
  },
];
