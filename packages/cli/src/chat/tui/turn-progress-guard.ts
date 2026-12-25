import type { ChatCompletionAudit } from "../completion-audit-posture.js";
import {
  implementationActionClauseCount,
  implementationBehaviorClauseCount,
  implementationBehaviorObligations,
} from "./implementation-request-scope.js";
import {
  createRedGreenEvidenceTracker,
  isTestExecution,
  WORKSPACE_MUTATION_TOOLS,
  type RedGreenEvidence,
  type RedGreenReproducer,
  type RedGreenVoid,
} from "./red-green-evidence.js";
import { OBSERVATIONAL_CACHE_WRITE_TOOLS } from "../interactive-verification.js";
import { commandText, SHELL_TOOL, shellCommandOnlyLooks } from "./red-green-shell.js";

export {
  implementationActionClauseCount,
  implementationBehaviorClauseCount,
  implementationBehaviorObligations,
} from "./implementation-request-scope.js";

export const IMPLEMENTATION_PROGRESS_NUDGE_AT = 16;
export const IMPLEMENTATION_PROGRESS_ESCALATE_AT = 28;
export const IMPLEMENTATION_AUDIT_NUDGE_AT = 8;
export const IMPLEMENTATION_AUDIT_ESCALATE_AT = 14;
/**
 * A completion gate withheld at the first edit (a failing reproducer preceded it) is owed once this
 * many non-edit tool results follow that edit without red→green: the rerun is not coming soon.
 */
export const IMPLEMENTATION_DEFERRED_GATE_AT = 4;

const IMPLEMENTATION_ACTION = /\b(?:add|build|change|create|debug|fix|implement|migrate|modify|patch|refactor|remove|repair|replace|update)\b/i;
const IMPLEMENTATION_SUBJECT = /\b(?:bug|checkout|class|code|codebase|commit|file|function|issue|method|module|package|repo(?:sitory)?|test)\b/i;
const EXPLICIT_CODE_WRITE = /\bwrite\b[^.!?\n]{0,80}\b(?:class|code|function|method|module|package|tests?)\b/i;

export interface ImplementationProgressNotice {
  readonly toolResultsWithoutMutation: number;
  readonly completionAuditToolResults?: number;
  readonly level: "nudge" | "escalate" | "completion" | "verification" | "audit-nudge" | "audit-escalate";
  readonly modelInstruction: string;
  readonly visibleReceipt: string;
}

export interface ImplementationCompletionContinuation {
  readonly modelInstruction: string;
  readonly visibleReceipt: string;
}

/**
 * How much completion auditing a turn gets.
 *
 * - `full` — every gate and the fresh-context critic, as the benchmark and unattended assemblies
 *   have always run them. The default, so a caller that says nothing keeps today's behaviour.
 * - `proportional` — the interactive chat posture. When the turn carries red→green evidence (a
 *   test-like command failed before the first edit and passes after the last one,
 *   red-green-evidence.ts), the audit LOOPS stand down: no completion gate, no verification gate,
 *   and — once the chat skeptic has actually judged the run (omega-runtime.ts) — no critic. That
 *   evidence is a speed heuristic read from command lines, not proof: the skeptic still reviews the
 *   turn's diff once, and where it did not (it abstained, failed or withheld judgement) the critic
 *   runs as it would without the evidence. The posture is `proportional` only where that skeptic
 *   is armed (completion-audit-posture.ts). A turn without it — no reproducer, no passing run after
 *   the last edit, a
 *   request listing several behaviors one reproducer cannot all witness, or a turn that touched the
 *   test, its runner config or its script (red-green-mutation.ts) — is audited in full.
 *
 *   For a bug-fix request the completion gate is WITHHELD at the first edit when a failing
 *   reproducer precedes it (its rerun decides), and issued as soon as red→green can no longer be
 *   what settles the turn: the evidence is withdrawn, a post-edit test run fails or is inconclusive,
 *   or {@link IMPLEMENTATION_DEFERRED_GATE_AT} tool results pass without it. A model that answers
 *   straight after its edit, with no rerun at all, sees no gate — its answer meets the fresh-context
 *   critic and the skeptic instead, because it carries no red→green evidence. Any other
 *   implementation request has no critic to fall back on, so its completion gate stays eager.
 */
export type ImplementationCompletionAudit = ChatCompletionAudit;

export interface ImplementationProgressGuardOptions {
  readonly completionAudit?: ImplementationCompletionAudit;
  /** Absolute workspace root, so the red→green tracker resolves `cd <root>` as the root. */
  readonly workspaceRoot?: string;
}

export interface ImplementationProgressGuard {
  observe(result: {
    readonly name: string;
    readonly ok: boolean;
    readonly detail?: string;
    readonly content?: unknown;
    /** The tool CALL's arguments (a shell's `cwd`, an edit's `path`). */
    readonly arguments?: unknown;
    /** The tool's declared `readOnly` annotation. */
    readonly readOnly?: boolean;
  }): ImplementationProgressNotice | undefined;
  /**
   * The fresh-context critic's instruction, or `undefined` when none is owed. Red→green waives it
   * only when `review.skepticJudged` says the chat skeptic actually judged the run (a `verified` or
   * `refuted` receipt); a caller that says nothing gets the critic, as without the evidence.
   */
  completionContinuation(
    answer: string,
    review?: { readonly skepticJudged?: boolean },
  ): ImplementationCompletionContinuation | undefined;
  /**
   * The red→green evidence that satisfies this turn's completion audit, or `undefined` when the
   * posture is `full`, the turn is not implementation work, or the evidence does not (or no longer)
   * hold. Read live: an edit after the last passing run withdraws it.
   */
  redGreenEvidence(): RedGreenEvidence | undefined;
  /**
   * The turn's first reproducer and what became of it (a passing rerun, a withdrawal), whatever the
   * posture — context for the skeptic, never a waiver.
   */
  redGreenReproducer(): RedGreenReproducer | undefined;
  /** How many commands of the turn only looked something up (`wc -l notes.txt`); undefined once anything else than reading ran. */
  readCommands(): number | undefined;
  /** Workspace keys the turn's recognised writers named, for the skeptic's diff. */
  touchedPaths(): readonly string[];
  snapshot(): {
    readonly enabled: boolean;
    /** The posture in force: `proportional` only when requested AND the request states at most one behavior. */
    readonly completionAudit: ImplementationCompletionAudit;
    /** The completion gate was withheld at the first edit because a failing reproducer preceded it. */
    readonly completionGateDeferred: boolean;
    readonly redGreen: boolean;
    /** Why red→green was withdrawn for the rest of the turn (a touched test, config or script). */
    readonly redGreenVoid: RedGreenVoid | undefined;
    readonly mutationObserved: boolean;
    readonly completionGateIssued: boolean;
    readonly verificationGateIssued: boolean;
    readonly completionContinuationIssued: boolean;
    readonly completionAuditToolResults: number;
    readonly toolResultsWithoutMutation: number;
  };
}

export function isImplementationTask(text: string): boolean {
  return (
    (IMPLEMENTATION_ACTION.test(text) && IMPLEMENTATION_SUBJECT.test(text))
    || EXPLICIT_CODE_WRITE.test(text)
  );
}

export function createImplementationProgressGuard(
  task: string,
  options: ImplementationProgressGuardOptions = {},
): ImplementationProgressGuard {
  const enabled = isImplementationTask(task);
  const independentReviewEnabled = /\b(?:bug|fix|issue|regression|repair)\b/iu.test(task);
  const obligations = implementationBehaviorObligations(task);
  // One reproducer witnesses one behavior. A request that lists several — one obligation per line,
  // conjoined imperatives ("fix X and add flag Y"), or further behaviors in one clause ("so it
  // handles unicode and also empty strings") — keeps the row-by-row audit: "baseline-failing
  // evidence for one row cannot satisfy another".
  const proportional = options.completionAudit === "proportional"
    && obligations.length <= 1
    && implementationActionClauseCount(task) <= 1
    && implementationBehaviorClauseCount(task) <= 1;
  const redGreen = createRedGreenEvidenceTracker(
    options.workspaceRoot !== undefined ? { workspaceRoot: options.workspaceRoot } : {},
  );
  let mutationObserved = false;
  let completionGateIssued = false;
  let completionGateDeferred = false;
  let postEditToolResults = 0;
  let verificationGateIssued = false;
  let completionContinuationIssued = false;
  let completionAuditToolResults = 0;
  let toolResultsWithoutMutation = 0;
  let readCommands: number | undefined = 0;
  const satisfiedByRedGreen = (): boolean => proportional && redGreen.evidence() !== undefined;

  return {
    observe(result) {
      const observation = redGreen.record(result);
      if (SHELL_TOOL.test(result.name)) {
        // The recorded command line only: `detail` is display text and can be cut.
        const looked = result.ok && shellCommandOnlyLooks(commandText({ name: result.name, ok: true, content: result.content }));
        readCommands = looked && readCommands !== undefined ? readCommands + 1 : undefined;
      } else if (result.readOnly !== true && !OBSERVATIONAL_CACHE_WRITE_TOOLS.has(result.name)) readCommands = undefined;
      if (!enabled) return undefined;
      if (completionContinuationIssued) {
        completionAuditToolResults += 1;
        if (completionAuditToolResults === IMPLEMENTATION_AUDIT_NUDGE_AT) {
          return completionAuditNotice(toolResultsWithoutMutation, completionAuditToolResults, "audit-nudge");
        }
        if (completionAuditToolResults === IMPLEMENTATION_AUDIT_ESCALATE_AT) {
          return completionAuditNotice(toolResultsWithoutMutation, completionAuditToolResults, "audit-escalate");
        }
        return undefined;
      }
      if (mutationObserved) {
        if (observation !== "mutation") postEditToolResults += 1;
        if (satisfiedByRedGreen()) return undefined;
        if (
          completionGateDeferred &&
          !completionGateIssued &&
          (
            redGreen.voided() !== undefined ||
            observation === "failed" ||
            observation === "inconclusive" ||
            postEditToolResults >= IMPLEMENTATION_DEFERRED_GATE_AT
          )
        ) {
          // Red→green can no longer be what settles this turn soon: the withheld gate is owed now.
          completionGateIssued = true;
          return progressNotice(toolResultsWithoutMutation, "completion", obligations);
        }
        // A withheld completion gate waited for the reproducer's rerun; only a PASSING test run
        // that still is not red→green (a different test) falls back to the verification gate.
        const testCompleted = completionGateDeferred
          ? observation === "passed"
          : result.ok && isTestExecution(result.name, result.detail, result.content);
        if (
          (completionGateIssued || completionGateDeferred) &&
          !verificationGateIssued &&
          testCompleted
        ) {
          verificationGateIssued = true;
          return progressNotice(toolResultsWithoutMutation, "verification", obligations);
        }
        return undefined;
      }
      if (result.ok && WORKSPACE_MUTATION_TOOLS.has(result.name.toLowerCase())) {
        mutationObserved = true;
        if (proportional && independentReviewEnabled && redGreen.hasReproducer() && redGreen.voided() === undefined) {
          // The pre-edit reproducer the completion gate asks for already exists; its rerun decides.
          // Only for a bug-fix request: if the rerun never comes, its critic is the fallback.
          completionGateDeferred = true;
          return undefined;
        }
        completionGateIssued = true;
        return progressNotice(toolResultsWithoutMutation, "completion", obligations);
      }
      toolResultsWithoutMutation += 1;
      if (toolResultsWithoutMutation === IMPLEMENTATION_PROGRESS_NUDGE_AT) {
        return progressNotice(toolResultsWithoutMutation, "nudge", obligations);
      }
      if (toolResultsWithoutMutation === IMPLEMENTATION_PROGRESS_ESCALATE_AT) {
        return progressNotice(toolResultsWithoutMutation, "escalate", obligations);
      }
      return undefined;
    },
    completionContinuation(_answer, review) {
      if (
        !enabled ||
        !independentReviewEnabled ||
        !mutationObserved ||
        completionContinuationIssued ||
        // Red→green stands in for the critic only beside a skeptic that looked at the diff.
        (satisfiedByRedGreen() && review?.skepticJudged === true) ||
        // A withheld completion gate whose red→green never materialized falls back to the critic.
        !(verificationGateIssued || completionGateDeferred)
      ) {
        return undefined;
      }
      completionContinuationIssued = true;
      return {
        modelInstruction: [
          "[implementation completion continuation]",
          "Run a fresh-context implementation critic pass. The prior assistant/tool transcript is intentionally omitted; do not trust its answer or assume the candidate patch is complete merely because its visible suite passed.",
          originalTaskBlock(task),
          obligationBlock(obligations),
          "Treat the current workspace as an untrusted candidate. Start with its diff against HEAD and the narrow source/tests it changes; do not repeat broad repository orientation.",
          "Build a compact requirement/evidence ledger and audit each row independently. Every row needs a focused regression that distinguishes the untouched baseline from the candidate; baseline-failing evidence for one row cannot satisfy another row, and a production diff that only restates existing behavior is not evidence.",
          "General rules require generalized evidence. When inputs admit equivalent or repeated forms, a single concrete example is insufficient: use at least one symbolic or parameterized representative in addition to the literal case. For symbolic/math code, check normalized equivalents, arbitrary periodic or shift parameters, and neighboring assumptions such as positive, nonnegative, and zero. For other domains, use parameterized syntax, state-transition, boundary, and error variants.",
          `Keep this critic bounded: by ${IMPLEMENTATION_AUDIT_NUDGE_AT} completed tool results you must be editing or running the distinguishing regression; after ${IMPLEMENTATION_AUDIT_ESCALATE_AT}, do not start new inspection.`,
          "Make any missing production/test edits, inspect the final diff against HEAD, and rerun the focused verification. Finish with the corrected result, not a restatement of the prior answer.",
        ].join("\n"),
        visibleReceipt: "Fresh-context completion audit: independently rechecking every requested behavior against baseline-distinguishing evidence.",
      };
    },
    redGreenEvidence() {
      return enabled && proportional ? redGreen.evidence() : undefined;
    },
    redGreenReproducer() {
      return redGreen.reproducer();
    },
    readCommands() {
      return readCommands;
    },
    touchedPaths() {
      return redGreen.touchedPaths();
    },
    snapshot() {
      return {
        enabled,
        completionAudit: proportional ? "proportional" : "full",
        completionGateDeferred,
        redGreen: satisfiedByRedGreen(),
        redGreenVoid: redGreen.voided(),
        mutationObserved,
        completionGateIssued,
        verificationGateIssued,
        completionContinuationIssued,
        completionAuditToolResults,
        toolResultsWithoutMutation,
      };
    },
  };
}

function originalTaskBlock(task: string): string {
  const normalized = task.trim();
  const maxChars = 12_000;
  if (normalized.length <= maxChars) {
    return `Original user task:\n${normalized}`;
  }
  const headChars = 8_000;
  const tailChars = maxChars - headChars;
  return [
    "Original user task (middle omitted for a bounded critic context):",
    normalized.slice(0, headChars),
    "...[task middle omitted]...",
    normalized.slice(-tailChars),
  ].join("\n");
}

function obligationBlock(obligations: readonly string[]): string {
  if (obligations.length === 0) {
    return "Original-request obligations: re-read the user's stated behavior changes and verify each independently.";
  }
  return [
    "Original-request behavior obligations (derived verbatim; each needs independent evidence):",
    ...obligations.map((obligation, index) => `${index + 1}. ${obligation}`),
  ].join("\n");
}

function completionAuditNotice(
  toolResultsWithoutMutation: number,
  completionAuditToolResults: number,
  level: "audit-nudge" | "audit-escalate",
): ImplementationProgressNotice {
  const escalating = level === "audit-escalate";
  return {
    toolResultsWithoutMutation,
    completionAuditToolResults,
    level,
    modelInstruction: escalating
      ? [
          "[implementation completion critic: escalation]",
          `The fresh completion critic has completed ${completionAuditToolResults} tool results. Stop all new inspection now.`,
          "Use the evidence already gathered to make the smallest remaining edit, run the single most distinguishing regression, inspect the final diff, and finish. If no correction is justified, finish with the concrete row-by-row evidence instead of continuing to search.",
        ].join("\n")
      : [
          "[implementation completion critic: progress guard]",
          `The fresh completion critic has completed ${completionAuditToolResults} tool results. The review must now converge.`,
          "Do not start another broad read or probe batch. The next actions must be the missing production/test edit and its distinguishing regression, or a final row-by-row evidence statement.",
          "For a generalized rule, a fixed example is not distinguishing evidence when a symbolic or parameterized equivalent is possible.",
        ].join("\n"),
    visibleReceipt: escalating
      ? `Completion critic boundary: ${completionAuditToolResults} tool results; new inspection must stop.`
      : `Completion critic guard: ${completionAuditToolResults} tool results; review is being forced to converge.`,
  };
}

function progressNotice(
  toolResultsWithoutMutation: number,
  level: ImplementationProgressNotice["level"],
  obligations: readonly string[],
): ImplementationProgressNotice {
  const modelInstruction = level === "verification"
    ? [
        "[implementation verification gate]",
        "A test command completed after the first workspace mutation. Do not finish until every independently requested behavior has baseline-failing evidence or a corresponding production change plus a focused regression.",
        obligationBlock(obligations),
        "Audit the original request row by row. Passing examples that were already green on the untouched baseline do not satisfy a row, even when the broad suite passes.",
        "Choose only applicable domain invariants: symbolic/math code should cover equivalent normalized forms, periodic or shift identities, and neighboring assumption properties; parsers should cover alternate syntax and whitespace; stateful code should cover repeated and transition cases; APIs should cover boundary and error variants.",
        "If any row lacks distinguishing evidence, add the smallest focused regression and implementation change now, inspect the final diff, and rerun the focused test. Otherwise state the baseline-failing evidence for each row in the final answer.",
      ].join("\n")
    : level === "completion"
    ? [
        "[implementation completion gate]",
        `The first successful workspace mutation followed ${toolResultsWithoutMutation} completed tool results. Perform a deliberate completion audit before a final answer.`,
        obligationBlock(obligations),
        "Compare every requested behavior with the production diff and the pre-edit reproducer. A green check that already passed before the edit is not evidence that the requested behavior was implemented.",
        "If the simplest literal case already existed, or a requested behavior has no corresponding production change, derive and test the smallest adjacent boundary, equivalent form, or domain invariant that distinguishes a real fix from the already-passing baseline.",
        "Use at most two narrowly targeted reads or probes before the next edit. Then inspect the resulting diff and run the focused regression plus the relevant suite.",
        "Do not merely restate the first patch or finish from a broad green test count.",
      ].join("\n")
    : level === "nudge"
    ? [
        "[implementation progress guard]",
        `This turn has completed ${toolResultsWithoutMutation} tool results without a successful workspace mutation tool.`,
        "Inspection is sufficient. On the next step, either edit with a workspace mutation tool and inspect the diff, run the exact failing target test if no failing reproducer exists yet, or state the concrete blocker.",
        "Do not start another broad read, search, or probe batch.",
      ].join("\n")
    : [
        "[implementation progress guard: escalation]",
        `This turn has completed ${toolResultsWithoutMutation} tool results without a successful workspace mutation tool.`,
        "Stop inspecting. The next tool action must be the smallest justified edit or the exact target test needed to unblock that edit; otherwise finish now with the concrete local blocker.",
      ].join("\n");
  return {
    toolResultsWithoutMutation,
    level,
    modelInstruction,
    visibleReceipt: level === "verification"
      ? "Verification gate: tests ran after the first edit; each requested behavior now requires baseline-distinguishing evidence."
      : level === "completion"
        ? `Completion gate: first workspace edit recorded after ${toolResultsWithoutMutation} prior tool results; behavior-to-diff verification is required before finishing.`
      : level === "nudge"
        ? `Progress guard: ${toolResultsWithoutMutation} tool results without a workspace edit; course correction injected.`
        : `Progress guard escalated: ${toolResultsWithoutMutation} tool results without a workspace edit; inspection must stop.`,
  };
}
