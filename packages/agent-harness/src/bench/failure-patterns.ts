// Failure-pattern classification — one concern: failed attempts → categories → suspect components.
//
// This is the module the whole program exists for: it turns bench failures into a RANKED list of
// Omega components to improve. Every predicate is pure and deterministic over
// (AttemptRecord, TraceEvent[]) — the trace JSONL is the authority for organ signals
// (context.fresh_start, context.rot.detected, tool_forge.proposed/adopted, tool.finished ok:false,
// tool.reliability.applied, model.spend_budget.blocked …); result.diagnostics is the coarse
// fallback when a trace is missing. Infra evidence (prepare crashes, host gaps) never reaches this
// module — the runner fences it — so what remains excluded here is only MID-RUN infra (sandbox
// boundary, provider resolution), flagged `excluded` and kept out of component attribution.

import type { AttemptRecord } from "./types.js";

export type FailureCategory =
  | "wrong_answer" // completed, graded fail, nothing else explains it → verification/reasoning
  | "gave_up_early" // graded fail with barely any attempt (no tools, ≤2 turns)
  | "loop_stall" // fixation: fresh-starts fired, or many calls over ≤2 distinct tools
  | "tool_error_cascade" // ≥3 tool errors or a reliability fail_fast halt
  | "context_rot" // rot signals detected during the run
  | "missing_capability" // forge proposed-but-not-adopted, governance denies, dependency-missing errors
  | "budget_exhausted" // token/turn ceiling hit before an answer
  | "timeout" // the bench clock aborted the attempt
  | "agent_crash" // the loop threw with no turns run (excluded from attribution)
  | "env_error" // mid-run sandbox/provider infrastructure failure (excluded)
  | "grader_error"; // the adapter's grader crashed (excluded)

/** Minimal trace-event view the classifier needs (parsed tolerantly from the attempt JSONL). */
export interface TraceEventLite {
  readonly kind: string;
  readonly data?: Readonly<Record<string, unknown>>;
}

export interface AttemptClassification {
  readonly taskId: string;
  readonly trialIndex: number;
  readonly category: FailureCategory;
  /** One-line concrete evidence for the category (from score.reason / trace counts / error text). */
  readonly evidence: string;
  /** Component ids this failure implicates (weight split evenly across them in the ranking). */
  readonly suspects: readonly string[];
  /** True ⇒ not agent capability evidence (infra/grader) — reported but never attributed. */
  readonly excluded: boolean;
}

export interface CategoryRollup {
  readonly category: FailureCategory;
  readonly count: number;
  /** Share of non-excluded failures. */
  readonly share: number;
  readonly suspects: readonly string[];
  readonly examples: readonly { readonly taskId: string; readonly evidence: string }[];
}

export interface ComponentRanking {
  readonly component: string;
  /** Failure mass attributed (each failure splits weight 1 evenly over its suspects). */
  readonly attributed: number;
  readonly share: number;
}

export interface FailurePatternReport {
  readonly attempts: number;
  readonly passed: number;
  readonly failures: number;
  readonly excluded: number;
  readonly categories: readonly CategoryRollup[];
  /** THE output: components ranked by attributed failure mass — the improvement worklist. */
  readonly componentRanking: readonly ComponentRanking[];
  readonly perAttempt: readonly AttemptClassification[];
}

const ENV_ERROR_RE = /sandbox|docker|container|workdir|ENOTFOUND|ECONNREFUSED|ECONNRESET|provider|credential|composition failed/i;
const DEPENDENCY_RE = /command not found|No module named|Cannot find module|ImportError|ModuleNotFoundError|is not recognized/i;

function count(events: readonly TraceEventLite[], kind: string, predicate?: (data: Record<string, unknown>) => boolean): number {
  let n = 0;
  for (const event of events) {
    if (event.kind !== kind) continue;
    if (predicate === undefined || predicate(event.data ?? {})) n += 1;
  }
  return n;
}

/**
 * Classify one attempt. Returns undefined for passes and runner-fenced infra skips (not failures).
 * First matching predicate wins — ordered from most-mechanical evidence to the wrong_answer fallback.
 */
export function classifyAttempt(record: AttemptRecord, events: readonly TraceEventLite[] = []): AttemptClassification | undefined {
  if (record.infra?.skipped === true) return undefined;
  if (record.score.pass) return undefined;
  const { result } = record;
  const base = { taskId: record.taskId, trialIndex: record.trialIndex };

  if (record.score.grader === "grader-error") {
    return { ...base, category: "grader_error", evidence: record.score.reason ?? "grader crashed", suspects: [], excluded: true };
  } else if (result.failureCode === TASK_CHECK_FAILED) return taskCheckRefuted(record, base); // the task's own check refuted it: graded, before any reading of the error text
  if (result.error !== undefined && ENV_ERROR_RE.test(result.error) && result.status === "failed") {
    return { ...base, category: "env_error", evidence: result.error, suspects: [], excluded: true };
  }
  if (result.status === "failed" && result.turns === 0) {
    return { ...base, category: "agent_crash", evidence: result.error ?? "loop threw before the first turn", suspects: [], excluded: true };
  }
  if (result.status === "canceled") {
    return {
      ...base,
      category: "timeout",
      evidence: result.error ?? "attempt aborted by the bench clock",
      suspects: ["efficiency", "context-manager"],
      excluded: false
    };
  }
  if (result.status === "budget_exhausted") {
    const spendBlocked = count(events, "model.spend_budget.blocked") > 0;
    return {
      ...base,
      category: "budget_exhausted",
      evidence: result.error ?? (spendBlocked ? "spend budget blocked a model call" : "turn budget exhausted"),
      suspects: spendBlocked ? ["governance", "efficiency"] : ["efficiency", "context-manager"],
      excluded: false
    };
  }

  const toolErrors = Math.max(result.toolFailures, count(events, "tool.finished", (d) => d["ok"] === false));
  const reliabilityHalts = Math.max(result.diagnostics?.reliabilityHalts ?? 0, count(events, "tool.reliability.applied"));
  if (toolErrors >= 3 || reliabilityHalts > 0) {
    return {
      ...base,
      category: "tool_error_cascade",
      evidence: `${toolErrors} tool errors, ${reliabilityHalts} reliability halts`,
      suspects: ["toolkit", "tool-skill", "tool-forge"],
      excluded: false
    };
  }

  const rotSignals = (result.diagnostics?.rotSignals.length ?? 0) + count(events, "context.rot.detected");
  if (rotSignals > 0) {
    return {
      ...base,
      category: "context_rot",
      evidence: `${rotSignals} context-rot signals (${(result.diagnostics?.rotSignals ?? []).join(", ") || "trace"})`,
      suspects: ["context-manager", "rot-detector"],
      excluded: false
    };
  }

  const freshStarts = count(events, "context.fresh_start");
  const fixated = result.toolCalls >= 8 && result.toolsUsed.length <= 2;
  if (freshStarts > 0 || fixated) {
    return {
      ...base,
      category: "loop_stall",
      evidence: freshStarts > 0 ? `${freshStarts} fresh-starts fired` : `${result.toolCalls} calls over ${result.toolsUsed.length} tools`,
      suspects: ["context-manager", "curiosity"],
      excluded: false
    };
  }

  const forgeProposed = count(events, "tool_forge.proposed");
  const forgeAdopted = count(events, "tool_forge.adopted");
  const governanceDenies = count(events, "tool.preaction.denied") + count(events, "tool.syscall.denied");
  const dependencyMiss = result.error !== undefined && DEPENDENCY_RE.test(result.error);
  if ((forgeProposed > 0 && forgeAdopted === 0) || governanceDenies > 0 || dependencyMiss) {
    return {
      ...base,
      category: "missing_capability",
      evidence:
        governanceDenies > 0
          ? `${governanceDenies} governance denies`
          : dependencyMiss
            ? (result.error as string)
            : `forge proposed ${forgeProposed}×, adopted 0`,
      suspects: ["toolkit", "tool-forge", "governance"],
      excluded: false
    };
  }

  if (result.toolCalls === 0 && result.turns <= 2) {
    return {
      ...base,
      category: "gave_up_early",
      evidence: `answered in ${result.turns} turn(s) with zero tool use`,
      suspects: ["model-core", "pressure", "adversarial-verify"],
      excluded: false
    };
  }

  return {
    ...base,
    category: "wrong_answer",
    evidence: record.score.reason ?? "graded fail",
    suspects: ["adversarial-verify", "model-core"],
    excluded: false
  };
}

/** Build the full report over a run's attempts (trace loader injected so tests stay pure). */
export function buildFailureReport(
  records: readonly AttemptRecord[],
  loadTrace: (record: AttemptRecord) => readonly TraceEventLite[] = () => []
): FailurePatternReport {
  const scored = records.filter((r) => r.infra?.skipped !== true);
  const classifications: AttemptClassification[] = [];
  for (const record of scored) {
    const classification = classifyAttempt(record, loadTrace(record));
    if (classification !== undefined) classifications.push(classification);
  }
  const attributable = classifications.filter((c) => !c.excluded);

  const byCategory = new Map<FailureCategory, AttemptClassification[]>();
  for (const c of classifications) {
    const list = byCategory.get(c.category) ?? [];
    list.push(c);
    byCategory.set(c.category, list);
  }
  const categories: CategoryRollup[] = [...byCategory.entries()]
    .map(([category, group]) => ({
      category,
      count: group.length,
      share: attributable.length > 0 && !group[0]!.excluded ? group.length / attributable.length : 0,
      suspects: group[0]!.suspects,
      examples: group.slice(0, 3).map((c) => ({ taskId: c.taskId, evidence: c.evidence }))
    }))
    .sort((a, b) => b.count - a.count);

  const mass = new Map<string, number>();
  for (const c of attributable) {
    for (const suspect of c.suspects) {
      mass.set(suspect, (mass.get(suspect) ?? 0) + 1 / c.suspects.length);
    }
  }
  const totalMass = [...mass.values()].reduce((s, v) => s + v, 0);
  const componentRanking: ComponentRanking[] = [...mass.entries()]
    .map(([component, attributed]) => ({ component, attributed, share: totalMass > 0 ? attributed / totalMass : 0 }))
    .sort((a, b) => b.attributed - a.attributed);

  return {
    attempts: scored.length,
    passed: scored.filter((r) => r.score.pass).length,
    failures: classifications.length,
    excluded: classifications.filter((c) => c.excluded).length,
    categories,
    componentRanking,
    perAttempt: classifications,
    verifierFalseAccepts: countVerifierFalseAccepts(scored)
  };
}

/** Parse an attempt-trace JSONL string tolerantly (bad lines skipped — a crashed run's tail is still evidence). */
export function parseTraceJsonl(text: string): TraceEventLite[] {
  const events: TraceEventLite[] = [];
  for (const line of text.split("\n")) {
    if (line.trim().length === 0) continue;
    try {
      const parsed = JSON.parse(line) as { kind?: unknown; data?: unknown };
      if (typeof parsed.kind === "string") {
        events.push({
          kind: parsed.kind,
          ...(typeof parsed.data === "object" && parsed.data !== null ? { data: parsed.data as Record<string, unknown> } : {})
        });
      }
    } catch {
      // tolerated: partial line from a crashed attempt
    }
  }
  return events;
}

/** `AgentTaskResult.failureCode` of a run the task's own completion check refuted (create-harness-agent.ts, society.ts). */
const TASK_CHECK_FAILED = "task_check_failed";

/**
 * A run the task's own completion check refuted is a graded failure of the agent's work: `gave_up_early` under that class's
 * rule (no tools, at most two turns), else `wrong_answer`. It is classed from its failure code first, so the check's own
 * reason, which may name a workdir, a sandbox or a provider, does not file it as an environment error.
 */
function taskCheckRefuted(record: AttemptRecord, base: { readonly taskId: string; readonly trialIndex: number }): AttemptClassification {
  const { result } = record;
  if (result.toolCalls === 0 && result.turns <= 2) {
    return { ...base, category: "gave_up_early", evidence: `answered in ${result.turns} turn(s) with zero tool use; ${result.error ?? "the task's completion check did not pass"}`, suspects: ["model-core", "pressure", "adversarial-verify"], excluded: false };
  }
  return { ...base, category: "wrong_answer", evidence: record.score.reason ?? result.error ?? "the task's completion check did not pass", suspects: ["adversarial-verify", "model-core"], excluded: false };
}

/**
 * Value-free count of the run's verifier false-accepts: attempts the bench's grader scored unsolved although Omega's own
 * verifier verdict (`AgentTaskResult.verificationVerdict`) was `verified`. Counts and verdict enum names only.
 */
export interface VerifierFalseAccepts {
  /** Graded-unsolved attempts whose verifier verdict was `verified`. */
  readonly count: number;
  /** The denominator: attempts the grader scored unsolved (infra skips and grader crashes are not graded). */
  readonly unsolved: number;
  /** Those unsolved attempts by verifier verdict; `none` = no verdict recorded (for example the verifier was off). */
  readonly byVerdict: { readonly verified: number; readonly refuted: number; readonly unverified: number; readonly none: number };
}

/** `verifierFalseAccepts`, merged into the `FailurePatternReport` declared above (declared here so the cited lines keep their numbers). */
export interface FailurePatternReport {
  /** Always set by `buildFailureReport`; optional so a report written before this field still renders. */
  readonly verifierFalseAccepts?: VerifierFalseAccepts;
}

function countVerifierFalseAccepts(scored: readonly AttemptRecord[]): VerifierFalseAccepts {
  const byVerdict = { verified: 0, refuted: 0, unverified: 0, none: 0 };
  for (const record of scored) {
    if (record.score.pass || record.score.grader === GRADER_ERROR) continue;
    const verdict: unknown = record.result.verificationVerdict;
    if (verdict === "verified" || verdict === "refuted" || verdict === "unverified") byVerdict[verdict] += 1;
    else byVerdict.none += 1;
  }
  return { count: byVerdict.verified, unsolved: byVerdict.verified + byVerdict.refuted + byVerdict.unverified + byVerdict.none, byVerdict };
}

/** `TaskScore.grader` of an attempt whose grader crashed (see `classifyAttempt`): no graded outcome. */
const GRADER_ERROR = "grader-error";
