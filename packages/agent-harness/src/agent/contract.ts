// The seam between the composed agent and the benchmark harness.
//
// This file is intentionally DEPENDENCY-FREE (no `@omega/core`, no `@omega/bench`): it is the one
// contract both sides agree on. The universal agent (src/agent/create-universal-agent.ts) produces an
// `AgentRunner`; the bench harness (src/bench/runner.ts) consumes one. Keeping it pure means a bench
// adapter can be exercised against a fake runner in a unit test, and the agent can be driven by the
// TUI / managed offering / a benchmark without any of them importing the others.

import type {
  AlphaParityExecutionAttestation,
  AlphaParityOfficialGraderHandoff,
  AlphaParityReceipt
} from "./alpha-parity-receipt.js";
import type { Message, OmegaExecutionCompositionAttestation, RunVerificationVerdict, SocietyIntegratorWiring, SocietyRunResult, SocietyTelemetrySpend } from "@omega/core";
import type { SurfaceParityAttestation } from "./surface-parity-attestation.js";

/** Terminal disposition of a single agent attempt at a task. */
export type AgentTaskStatus =
  | "completed" // the loop finished and produced a terminal answer (no further tool calls), or the task's completion check passed
  | "failed" // the loop threw, ended in an error the runtime surfaced, or the task's completion check did not pass
  | "canceled" // aborted via the caller's AbortSignal (timeout / preemption)
  | "budget_exhausted"; // stopped because a spend/turn budget was hit before an answer

/** A file the caller seeds the agent's workspace with (used by coding / terminal benches). */
export interface AgentSeedFile {
  /** Path RELATIVE to the task workspace root. */
  readonly path: string;
  readonly contents: string;
}

/** Aggregate model usage for one attempt, when the provider reports it. */
export interface AgentUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** Total = input + output when the provider does not break it out separately. */
  readonly totalTokens: number;
  /** Priced spend for the attempt, when a cost model is wired; else absent (never fabricated as 0). */
  readonly costUsd?: number;
}

/** An artifact the agent left behind (content-addressed where the runtime hashes it). */
export interface AgentArtifact {
  /** Path relative to the workspace, or a logical id for a non-file deliverable. */
  readonly path: string;
  /** Content hash when the runtime produced one (lets the harness dedupe / verify). */
  readonly hash?: string;
  /** Inline contents when small enough to carry (a grader may read this directly). */
  readonly contents?: string;
}

/** Typed evidence that an attempt could not safely enter the model loop. */
export interface AgentTaskPreflightResult {
  readonly stage: "executed_verification";
  readonly status: "inconclusive";
  readonly code: "omega-agent-harness-executed-verification-preflight/v1";
  /** Stable machine-readable reason supplied by the trusted verifier adapter. */
  readonly reason: string;
}

/** One task handed to the agent — the frontier-harness "give it a task" envelope. */
export interface AgentTaskInput {
  /** Stable id of THIS attempt's task (the bench task id; trials of one spec share the spec id upstream). */
  readonly taskId: string;
  /** The natural-language instruction the agent must satisfy. */
  readonly goal: string;
  /** Absolute path to a scratch workspace the agent may read/write; absent ⇒ the agent makes an ephemeral one. */
  readonly workdir?: string;
  /** Files to seed into the workspace before the run (repo snapshot, fixtures, …). */
  readonly seedFiles?: readonly AgentSeedFile[];
  /** Narrow the agent to these tool names for this task (default-deny beyond them); absent ⇒ profile default. */
  readonly allowedTools?: readonly string[];
  /** Hard cap on model↔tool turns for this attempt; absent ⇒ profile default. */
  readonly maxTurns?: number;
  /**
   * Files the attempt must leave in its workspace, relative to it (`report.md`, `output/` for any file
   * directly in that folder, `output/*.docx`). A text-only turn then does not end a single-agent run
   * while one is missing, or while a file the answer names does not exist: core's completion contract
   * sends the model back once and then keeps the answer, and `completionContract` on the result says
   * what was missing. A society run does not apply it (its members run subtasks). Absent ⇒ no check.
   */
  readonly requiredOutputs?: readonly string[];
  /**
   * The strict verify gate for a single-agent run: after a change, only a successful run of the project's own test entry
   * point (found in the workdir) lets the model finish without the gate's reminder. ON by default for single-agent harness runs;
   * `"off"` turns it off. Absent ⇒ the profile's setting, and `"strict"` when it has none. In a society run, members take
   * the profile's gate; a task's own `verifyGate` does not reach them. ON by default; effect being measured.
   */
  readonly verifyGate?: "strict" | "off";
  /** Session id to group multi-turn interaction / memory scope; absent ⇒ derived from taskId. */
  readonly sessionId?: string;
  /**
   * The conversation so far, oldest first: the earlier turns of a multi-turn task, passed to the run as core's
   * `RunInput.history` (between the system message and this turn's `goal`). A caller that runs one task per user turn
   * passes the transcript it kept, so each turn sees the turns before it. Absent: the run starts from `goal` only.
   * A repair run carries its own history (the first run's transcript), which already includes this one.
   * Every profile carries it. Under a society or verified-society profile, each local member run (the integrating run
   * and each verified-tree node run too) gets it as its own `RunInput.history`, bounded by core's context handling as a
   * single run's is; a remote A2A member is sent its goal only. The planner (the society planner, or the verified
   * decomposer) gets its user and assistant turns, without tool calls or tool results, before the goal it plans.
   */
  readonly history?: readonly Message[];
  /** Marks the result `canceled` once aborted; stops model calls early only under a profile spend budget. */
  readonly signal?: AbortSignal;
  /** Free-form values. A single-agent run reads only `traceFile`; a society run passes them to each subtask. */
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** The evidence-backed outcome of one attempt — everything the harness needs to score + diagnose. */
export interface AgentTaskResult {
  readonly serviceResults?: Awaited<ReturnType<typeof import("@omega/core/effort-policy").settleServiceLeases>>;
  readonly settlement?: import("@omega/core/run-settlement").RunSettlement;
  readonly comparison?: import("@omega/core/run-settlement").RegressionComparison;
  readonly taskId: string;
  /** Present only when the strict verify gate was on: counters only (see `VerifyGateReport`). */
  readonly verifyGate?: import("@omega/core").VerifyGateReport;
  /** Present only when the task set a `deadline`: 1 when the finish message was sent, else 0. */
  readonly deadlineNudgeFired?: number;
  readonly status: AgentTaskStatus;
  /** The agent's terminal natural-language answer (empty string when it produced none). */
  readonly output: string;
  /** Number of model↔tool turns the loop ran. */
  readonly turns: number;
  /** Total tool calls dispatched across all turns. */
  readonly toolCalls: number;
  /** Distinct tool names the agent actually invoked (used to attribute a failure to a component). */
  readonly toolsUsed: readonly string[];
  /** How many tool calls returned an error result (the tool-friction signal for failure patterns). */
  readonly toolFailures: number;
  /**
   * JSON-safe summary of component signals, for coarse failure classification when the trace file is absent.
   * The trace JSONL stays the authority; this is the always-available fallback.
   */
  readonly diagnostics?: {
    /** Context-rot kinds detected during the run (e.g. "empty_result_consumed"). */
    readonly rotSignals: readonly string[];
    /** Count of reliability fail_fast halts applied to failed tool results. */
    readonly reliabilityHalts: number;
  };
  readonly usage?: AgentUsage;
  readonly artifacts: readonly AgentArtifact[];
  /** Epoch ms when the attempt started / ended (wall-clock; the harness derives time-to-completion). */
  readonly startedAtMs: number;
  readonly endedAtMs: number;
  /** Present when `status !== "completed"`: a short human-readable reason. */
  readonly error?: string;
  /**
   * Value-free, stable cause code present with `error`: `no_terminal_answer`, `provider_declined`, `turn_budget`,
   * `spend_budget`, `model_call_limit`, `output_limit_repeated`, `aborted`, `task_check_failed`, `attempts_integrity_refused` (workdir identity
   * mismatch or private-copy integrity validation failure), `attempts_not_applied` (private-copy attempts applied no copy),
   * `attempts_partially_applied` (apply wrote some changes and skipped others),
   * or `runtime_error:<constructor name>`. No message text.
   */
  readonly failureCode?: string;
  /** The limit that ended the attempt, present beside `error` when one did: what ran out and how much of it was allowed. */
  readonly failureLimit?: OmegaRunFailureLimit;
  /** Present when the task was rejected before model work because safe execution was unavailable. */
  readonly preflight?: AgentTaskPreflightResult;
  /**
   * The adversarial verifier's receipt for the final answer, when one ran: `status` is `verified`,
   * `abstained` or `refuted`. A `refuted` receipt on a `completed` run means the answer was delivered
   * although the model skeptic still objected after its repair retries; `refutation` says why. An
   * `abstained` receipt means no check judged the answer (for example the skeptic's model call
   * failed); `claim` says why.
   */
  readonly verification?: Readonly<Record<string, unknown>>;
  /**
   * Core's verdict on the delivered answer (`RunOutput.verificationVerdict`): `verified`, `refuted` or
   * `unverified`, present only when the run's adversarial verifier was active. It does not change
   * `status`: a `completed` run with `refuted` delivered an answer its own verifier rejected.
   */
  readonly verificationVerdict?: RunVerificationVerdict;
  /**
   * The completion contract's receipt when the task declared `requiredOutputs`: `status` is `met`,
   * `unmet` or `unchecked`, with `continuations` and the missing paths. An `unmet` receipt on a
   * `completed` run means the run ended without a declared file.
   */
  readonly completionContract?: Readonly<Record<string, unknown>>;
  /** Counters of the completion audit (`auditTriggered`, `auditPendingAtEnd`, `oneActionDeferrals`, `completionAuditEvaluations`); present only when the profile turns it on. */
  readonly completionAudit?: Readonly<Record<string, unknown>>;
  /**
   * Present only when the harness observed a completed alpha run with a verified isolated attempt
   * and successful attempt cleanup. Static composition cannot populate this field.
   */
  readonly alphaParityReceipt?: AlphaParityReceipt;
  /**
   * Present only for a completed isolated run whose public requirement evidence was honestly
   * unverified or incomplete. It is execution provenance, never a benchmark-quality pass.
   */
  readonly alphaParityExecutionAttestation?: AlphaParityExecutionAttestation;
  /**
   * Present only for a completed official Harbor run awaiting its independently bound grader.
   * This is a pending handoff and must never be interpreted as a benchmark-quality pass.
   */
  readonly alphaParityOfficialGraderHandoff?: AlphaParityOfficialGraderHandoff;
  /**
   * The nine audited composition facts of the assembly THIS attempt ran on
   * (invariant 1: a surface must not be assemblable without becoming measurable).
   *
   * It qualifies the number next to it and nothing else: it is a process-local diagnostic archive,
   * carries no signature, and can only refuse to call one surface's result predictive of another
   * (`surface-parity-gate.ts`). Absent when the attempt never reached composition — a seeding,
   * toolkit, or executed-verifier preflight failure has no assembly to describe.
   */
  readonly surfaceParityAttestation?: SurfaceParityAttestation;
  /**
   * The strict composition identity the transfer gate treats as its AUTHORITY
   * (`compareOmegaExecutionCompositionAttestations`); the nine surface facts are the legible
   * explanation layered on it. Present only when it could be sealed from the live controller — when
   * it is absent, `surfaceParityAttestation` reports every fact it would have supplied as `unknown`.
   *
   * Only the exact in-process object is live evidence; once this record is serialised to
   * `attempts.jsonl` the copy is an inspectable archive, never a parity authority.
   */
  readonly executionCompositionAttestation?: OmegaExecutionCompositionAttestation;
  /**
   * Composition attestations for flat-society members. The top-level society result is what the bench
   * persists, so member identities must not live only in the opaque transcript reference.
   */
  readonly societyMemberExecutionCompositionAttestations?: readonly OmegaExecutionCompositionAttestation[];
  /**
   * A flat society's width, present only when its `maxConcurrentSubtasks` is set: `asked` is that value, `ran` the
   * width its members ran at. Members that share one directory (the task's `workdir`, or a workspace the caller
   * declares shared) run one at a time until each gets a directory of its own: `ran` is then 1 and `reason` says why.
   */
  readonly societyWidth?: { readonly asked: number; readonly ran: number; readonly reason?: "sharedWorkdir" };
  /**
   * One row per member run of a flat society that returned a result, ordered by `startedAtMs`, then `subtaskId`:
   * the subtask, the member (`memberId`), the run's `sessionId`, and the start, end, status, turns and usage (when it
   * reports usage) of that member's own result. Present on every flat-society result; empty when no run returned one.
   */
  readonly societyMemberRuns?: readonly (AgentSocietyMemberRunWork & {
    readonly subtaskId: string;
    readonly memberId: string;
    readonly sessionId: string;
    readonly startedAtMs: number;
    readonly endedAtMs: number;
    readonly status: AgentTaskStatus;
    readonly turns: number;
    readonly usage?: AgentUsage;
  })[];
  /** An opaque handle to the full run transcript (RunOutput) for deep diagnosis; not scored directly. */
  readonly transcriptRef?: unknown;
}

/**
 * The one function the harness calls per task. A `UniversalAgentHandle.runTask` is an `AgentRunner`;
 * so is any stub or a fully-governed managed agent — the harness cannot tell them apart, which is the
 * point (identical wiring across TUI / managed / bench).
 */
export type AgentRunner = (task: AgentTaskInput) => Promise<AgentTaskResult>;

/** `societyOwnUsage`, merged into the `AgentTaskResult` declared above (declared here so the cited lines keep their numbers). */
export interface AgentTaskResult {
  /**
   * A flat society's own model calls apart from its member runs (the planner's, any role proposal, peer reply or `ask_member`
   * answer), summed from their replies. Each `societyMemberRuns` row's usage is that member run's own: core's total for the
   * run, a skeptic's calls included, else the replies it received when core returned no output. Under a spend budget the
   * rows and this add up to `usage`, the budget's total, save calls core's total leaves out (a failed attempt, metacognition,
   * tool forging). Without a budget `usage` is the members' sum, which leaves this out. Absent when none reported usage.
   */
  readonly societyOwnUsage?: AgentUsage;
}

/**
 * A flat-society member-run row's wave and copy costs, merged into each `societyMemberRuns` row above. Present only on a
 * society whose members worked in their own copies of the task's workdir (the result then has `societyWork`).
 */
export interface AgentSocietyMemberRunWork {
  /** The dependency wave the row's part ran in, from 0 (core's `waves`). Absent on the integrating run's row and a fix call's. */
  readonly waveIndex?: number;
  /**
   * The bytes of the part's own copy of the workdir, and the milliseconds spent copying it and merging it back, from
   * core's merge record of that copy; `"not recorded"` when the record does not give the figure (a part that worked in
   * the workdir itself has no copy, and no `mergeMs` when its copy was not merged). The harness computes none of them.
   */
  readonly copyBytes?: number | "not recorded";
  readonly copyMs?: number | "not recorded";
  readonly mergeMs?: number | "not recorded";
}

/** `writeGuard`, merged into the `AgentTaskResult` declared above. */
export interface AgentTaskResult {
  /**
   * Present only when the profile set `writeGuard: true`: the evaluation and refusal counters and one value-free event per
   * block (tool, argument name, reason code). A society or verified-society result sums the counters of every member and
   * node run it made and lists their events in the order those runs ended (`mergeWriteGuardReports`).
   */
  readonly writeGuard?: import("./write-guard.js").WriteGuardReport;
}

/** `societyWork`, merged into the `AgentTaskResult` declared above (declared here so the cited lines keep their numbers). */
export interface AgentTaskResult {
  /**
   * What core did with the members' own copies of the task's workdir: present when a flat society ran at a width above 1
   * with a task workdir and no workspace the caller declares shared, so that its members worked at the same time, each
   * part of a wave of two or more in a copy of its own, merged into the workdir after the wave.
   */
  readonly societyWork?: AgentSocietyWork;
}

/** What core did with a society's copies of the task's workdir, from its run result (`SocietyRunResult`). */
export interface AgentSocietyWork {
  /**
   * Core's report (`SocietyRunResult.workDirectory`): a merge record per part's copy and wave, every conflict (a path
   * members changed differently, which the workdir kept as it was before their wave, with each member and where its
   * version is), and the waves that ran one member at a time instead (`sequentialWaves`, with why: a workdir over 256 MiB
   * or 20,000 files, or one core could not copy). `conflictsDirectory` and each `savedPath` name core's folder of the
   * members' versions, made in the folder beside the task's workdir (`<workdir>.society`), never inside it; it stays.
   */
  readonly workDirectory?: SocietyRunResult["workDirectory"];
  /**
   * How many conflicts the integrating run settled on a task that names no required outputs, as core's records (one per path
   * and wave, a path held back under a conflicted path included; the answer's line counts distinct paths): all of them once
   * core marked each resolved, which it does only when the completion check passed; else 0, as with none or required outputs.
   */
  readonly conflictsSettledWithoutCheck: number;
  /** The planner's plan shape (`parts`, `chain` with its reason, or `single`), when core recorded one. */
  readonly planShape?: SocietyRunResult["planShape"];
  /** The dependency waves the plan ran in, in order. */
  readonly waves?: SocietyRunResult["waves"];
  /** The member that integrated the parts and ran the check, and whether it made none of them. */
  readonly integrator?: SocietyRunResult["integrator"];
  /** What the integrating run did: integrated, failed or not run, with why. */
  readonly integration?: SocietyRunResult["integration"];
  /**
   * What the completion check core ran decided, on every run whose members worked in copies unless it was stopped first.
   * With required outputs: whether they are there. With none: whether the integrating step settled every conflict by core's
   * own rule (passed, saying so, when there was none; else failed, naming each path not settled). With no time left on the
   * run's clock it reads not passed, and the run fails.
   */
  readonly completionCheck?: SocietyRunResult["completionCheck"];
  /** The one fix round after a completion check that did not pass. */
  readonly fixRound?: SocietyRunResult["fixRound"];
}

/** `planSubstituted`, merged into the `AgentSocietyWork` declared above (declared here so the cited lines keep their numbers). */
export interface AgentSocietyWork {
  /**
   * `true` when the parts that ran were core's own fallback lanes (`SocietyRunResult.planSubstituted`): the planner answered
   * "single", or gave a chain with no reason at a width above 1. Such a run is completed on its answer, as at a width of 1, only
   * with no conflict open, no failed or unmerged part, the parts integrated and the completion check passed. Absent when a plan ran.
   */
  readonly planSubstituted?: true;
}

/** Opt-in advisory timing for a single-agent attempt; no cancellation or command limit. */
export interface AgentTaskInput {
  /** Positive finite milliseconds from task start. At the threshold, one user notice asks the model to verify and finish, after the next tool-result batch. Absent ⇒ no notice or clock. */
  readonly wallClockBudgetMs?: number;
  /** Share of wallClockBudgetMs used before the notice; default 0.85, inclusive range 0.5..0.99. Invalid timing options throw before task setup. */
  readonly wrapUpAtFraction?: number;
  /** Core's run deadline (`{ inMs }` or `{ at }`) for a single-agent attempt: one finish message at 90%, and once the deadline has passed the run ends with the answer in hand. Absent ⇒ unchanged. */
  readonly deadline?: import("@omega/core").OmegaRunDeadline;
  /** Send the one finish message at 90%. Default on with `deadline`. */
  readonly deadlineFinishNudge?: boolean;
}

/** One part of a flat society's `societyTelemetry`: tokens and US dollars, each a number or `"unknown"` (core's `SocietyTelemetrySpend` without its call count). */
export type AgentSocietyTelemetrySpend = Omit<SocietyTelemetrySpend, "modelCalls">;

/** What a flat society task spent, per member run, for its integrating runs, for the society's own coordination, and in total. */
export interface AgentSocietyTelemetry {
  /** One entry per member run that returned a result, in the order they returned: the part, the member, the run's attempt at the part (from 1) and its status. */
  readonly members: readonly (AgentSocietyTelemetrySpend & {
    readonly partId: string;
    readonly memberId: string;
    readonly attempt: number;
    readonly status: AgentTaskStatus;
  })[];
  /**
   * The integrating runs, summed; present when one ran. With `SocietyConfig.integratorMode: "verifier-only"`, the
   * default, it is there whenever the integrating step applies (members in copies of the workdir), with core's
   * `SocietyIntegratorWiring` fields saying which path ran and whether a member conflict was left; its tokens and cost
   * are a known 0, since that path makes no integrating run. Absent fields mean the rewrite path.
   */
  readonly integrator?: AgentSocietyTelemetrySpend & { readonly memberId: string; readonly runs: number } & Partial<SocietyIntegratorWiring>;
  /** Judge calls core counted (a debate's, a criterion check's); present only when there were any. */
  readonly verifier?: AgentSocietyTelemetrySpend;
  /** The society's own model calls apart from its member and integrating runs (roles, bids, the planner, peer replies, asks), from core. */
  readonly coordination: AgentSocietyTelemetrySpend;
  /** Everything above added up: `"unknown"` where any part is. */
  readonly totals: AgentSocietyTelemetrySpend;
}

/** `societyTelemetry`, merged into the `AgentTaskResult` declared above (declared here so the cited lines keep their numbers). */
export interface AgentTaskResult {
  /** A flat society's spend per member run, integrator, coordination and in total; present when its members ran at the same time (a width above 1; see {@link AgentSocietyTelemetry}). */
  readonly societyTelemetry?: AgentSocietyTelemetry;
}

/**
 * A task's own check of its outcome (`AgentTaskInput.completionCheck`). Return `passed: true` when the task is done; any other
 * result, or a throw, has not passed, and `reason` says what is missing in words the agent is sent back with.
 */
export type AgentTaskCompletionCheck = (check: AgentTaskCompletionCheckContext) => AgentTaskCompletionVerdict | Promise<AgentTaskCompletionVerdict>;

/** What a completion check is given. */
export interface AgentTaskCompletionCheckContext {
  /** The run's answer, as `AgentTaskResult.output` holds it; "" when the final reply was empty. On a team run, the team's answer. */
  readonly answer: string;
  /** The task's workspace, where the agent's files are. */
  readonly workdir?: string;
  /** The task's signal, or one that does not fire when the task has none; on a team run, core's signal for the check. A check that takes long should stop on it. */
  readonly signal: AbortSignal;
  /**
   * A team run only: the parts of its plan, each id with the objective its member was given, so the verdict can name the
   * parts that fail (`failedParts`). Absent on a single-agent run.
   */
  readonly parts?: readonly { readonly id: string; readonly objective: string }[];
}

/** A completion check's verdict. */
export interface AgentTaskCompletionVerdict {
  /** `true` when the task is done. */
  readonly passed: boolean;
  /** When it has not passed: what is missing, in words the agent is sent back with. */
  readonly reason?: string;
  /**
   * A team run only: the ids of the parts that fail (from the check's `parts`). Only they get the fix round; with none, or
   * only ids the plan does not have, every part does. A single-agent run does not read it.
   */
  readonly failedParts?: readonly string[];
}

/** `completionCheck`, merged into the `AgentTaskInput` declared above (declared here so the cited lines keep their numbers). */
export interface AgentTaskInput {
  /**
   * The task's own check of its outcome. A single-agent run that ends in an answer, or in an empty final reply before its turn
   * limit, is judged by it: a check that passes completes the run, also when the model skeptic refuted the answer (the receipt
   * stays in `verification`); one that does not pass sends the agent back once, with its reason, and the run fails if the check
   * still does not pass. A team run (a flat society) applies it to the team's answer at any width, with core's one fix round:
   * the parts the verdict names (`failedParts`), else every part, are sent back once, the parts are joined (and integrated)
   * again, and the check's next verdict is final. When the members work in copies it is ANDed with the run's own check
   * (required outputs, else the settled conflicts). A run whose check does not pass in the end is `failed`, with the check's
   * reason in `error` and `failureCode` `task_check_failed`. A canceled single-agent run, or one stopped at a budget, is not
   * judged; a team stopped at a budget stays `budget_exhausted` whatever the check says. A verified society does not apply it.
   * Absent ⇒ no check.
   *
   * On a single-agent run the run the agent is sent back for has its own turn limit, so a checked attempt can take up to twice
   * `maxTurns`. It continues the first run's transcript; the result's `taskCheck` says whether it ran. No repair run follows a
   * first run that used the host's isolated verifier (`executedVerifierSandboxFor`), or that ran in a host sandbox
   * (`sandboxFor`) core disposes after the run: the first verdict then decides.
   */
  readonly completionCheck?: AgentTaskCompletionCheck;
}

/** The result's record of the task's completion check (`AgentTaskInput.completionCheck`). */
export interface AgentTaskCheckReceipt {
  /** The last verdict. */
  readonly status: "passed" | "failed";
  /** How many times the check ran: 1, or 2 when the agent was sent back. */
  readonly checks: number;
  /** How many times the agent was sent back with the check's reason (on a team run, whether the fix round ran): 0 or 1. */
  readonly repairs: number;
  /** The last verdict's reason, when it did not pass. */
  readonly reason?: string;
  /** A team run only: ids the check named that are not parts of the plan. */
  readonly unknownParts?: readonly string[];
}

/** `taskCheck`, merged into the `AgentTaskResult` declared above (declared here so the cited lines keep their numbers). */
export interface AgentTaskResult {
  /** Present when the task's completion check ran: its last verdict, how often it ran, and whether the agent was sent back. */
  readonly taskCheck?: AgentTaskCheckReceipt;
}

/** Cross-turn goal-stack carry, merged into `AgentTaskInput` and `AgentTaskResult` so cited lines keep their numbers. */
export interface AgentTaskInput {
  /** Optional goal-stack snapshot from an earlier turn of the same session; restored when `profile.carryGoalStack` is `true` and the session matches. */
  readonly goalStack?: import("@omega/core").GoalStackSnapshot;
}

export interface AgentTaskResult {
  /** Present when `profile.carryGoalStack` is `true`: end-of-turn goal-stack snapshot stamped with the run's session identifier. */
  readonly goalStack?: import("@omega/core").GoalStackSnapshot;
}
import type { OmegaRunFailureLimit } from "@omega/core"; // last, so the lines above keep their numbers
