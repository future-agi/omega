import { isConversationalTurn } from "../../society/engagement-gate.js";
import type { ChatCompletionAudit } from "../completion-audit-posture.js";
import {
  implementationActionClauseCount,
  implementationBehaviorClauseCount,
  implementationBehaviorObligations,
} from "./implementation-request-scope.js";
import {
  createRedGreenEvidenceTracker,
  isTestExecution,
  lastFailedTest,
  mayHoldATestRun,
  WORKSPACE_MUTATION_TOOLS,
  type RedGreenEvidence,
  type RedGreenReproducer,
  type RedGreenVoid,
} from "./red-green-evidence.js";
import { contentReportsFailure } from "./tool-result-status.js";
import { onlyLooks, shownCommand } from "../interactive-verification.js";
import { workspaceMutation } from "./red-green-mutation.js";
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
 * - `full`: every gate and the fresh-context critic, as benchmarks, unattended surfaces and `--lean` run them. The
 *   default, so a caller that says nothing keeps them.
 * - `proportional`: the interactive chat whose second model is armed (completion-audit-posture.ts). A change gets ONE
 *   check: that model looks at the finished work (omega-runtime.ts), whatever the words were: code that changed after "that is
 *   wrong, it should return 5" is a change too. The critic is owed only after an order to repair something, tested in this
 *   turn, when that model gave no judgement: its call failed. No gate asks for
 *   more proof on the way. Only a request with several wishes is reminded of each of them, once, after its first edit:
 *   that rides on a request that is sent anyway.
 *
 * Red→green evidence (red-green-evidence.ts) decides nothing here but how the second model is asked: once, without a
 * repair round.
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
   * The fresh-context critic's instruction, or `undefined` when none is owed. It is dear: several requests and cards. So
   * only the `full` posture has it, never a `proportional` turn, whose one check is the second model's.
   */
  completionContinuation(answer: string): ImplementationCompletionContinuation | undefined;
  /** An order to repair something, in a `proportional` turn that tested it and changed code: the second model has to look. */
  isTestedRepair(): boolean;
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
  /** The last test run of a turn that changed a file or was asked for work, when it failed: its command, masked. */
  failedTest(): string | undefined;
  /** Something else than a note, a list or a page that was the wish itself was changed: the second model judges the turn. */
  hasChangedCode(): boolean;
  /** The person only takes something back ({@link isTakeBack}): no check of any kind, nor a reminder. */
  takesBack(): boolean;
  /** How many commands of the turn only looked something up (`wc -l notes.txt`); undefined once anything else than reading ran. */
  readCommands(): number | undefined;
  /** Workspace keys the turn's recognised writers named, for the skeptic's diff. */
  touchedPaths(): readonly string[];
  snapshot(): {
    readonly enabled: boolean;
    /** The posture in force: `proportional` only when requested AND the request states at most one behavior. */
    readonly completionAudit: ImplementationCompletionAudit;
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

const OF_BEFORE = "the\\s+(?:old|previous|original|earlier)\\s+(?:version|state|code|file|one|way)s?(?=\\s*(?:$|[.,;:!?\\n]|(?:again|back|of|please)\\b))";
const LAST_CHANGE = "(?:it|that|this|them|these|those|everything|all(?:\\s+of\\s+(?:it|that|them))?|(?:the|that|this|your|my|those|these)(?:\\s+(?:last|latest|previous))?\\s+(?:change|commit|edit|fix)(?:es|s)?)";
/** The ways to take something back, each at the start of a clause. */
const TAKE_BACK = new RegExp(`(?:^|[.,;:!?\\n])\\s*(?:(?:please|no|oh|ok|okay|sorry|wait|stop|actually|hmm?|well|just|now|then|can you|could you|would you)\\b[\\s,.:;!-]*)*(?:${[
  "undo\\b(?!\\s+(?:action|button|command|feature|function|history|key|shortcut|stack|support)\\b)",
  `(?:revert|roll\\s*back)(?=\\s*(?:$|[.,;:!?\\n]|(?:and|to)\\b|${LAST_CHANGE}\\b))`,
  `(?:take|put|change|bring)\\s+${LAST_CHANGE}\\s+back\\b`,
  `go\\s+back(?=\\s*(?:$|[.,;:!?\\n]|to\\s+(?:how|what|before|the\\s+way\\b|${OF_BEFORE})))`,
  `(?:bring|get|give\\s+me|i\\s+want|put|restore)\\s+(?:back\\s+)?${OF_BEFORE}`,
  `(?:discard|drop|get\\s+rid\\s+of|remove|throw\\s+away)\\s+(?:(?:that|this|your|the\\s+last|the\\s+latest)\\s+(?:last\\s+)?(?:change|edit)s?|what\\s+you\\s+(?:just\\s+)?(?:added|changed|did|wrote))\\b`,
].join("|")})`, "iu");
const FURTHER_WISH = /(?:^|[.,;:!?\n]|\b(?:and|then|but|instead)\b)\s*(?:(?:please|then|just|also|instead)\s+)*(?:add|build|change|create|fix|implement|make|move|refactor|rename|replace|rewrite|try|turn|use|write)\b(?!\s+(?:it|that|this|them|everything)\s+back\b)/iu;
/** "undo that", "revert it", "take that back", and nothing else: the person wants the state from before, not a proof that it is right. */
export const isTakeBack = (text: string): boolean => TAKE_BACK.test(text) && !FURTHER_WISH.test(text);

/** Notes, lists and tables: a critic of code has nothing to test in them. */
const TEXT_FILE = /\.(?:md|mdx|markdown|txt|text|rst|adoc|org|tex|rtf|csv|tsv|ics|vcf|srt|vtt|log)$/iu;
/** Pages, pictures and data: part of a program where a repair is asked for, else often the wish itself ("make me a birthday page"). */
const PAGE_OR_DATA_FILE = /\.(?:html?|css|svg|json|xml|ya?ml)$/iu;

/** Whether the words ask for work ("fix it", "write a test"), so that an answer can claim that it is done. */
const ordersWork = (text: string): boolean => IMPLEMENTATION_ACTION.test(text) || EXPLICIT_CODE_WRITE.test(text);

/** {@link ImplementationProgressGuard.failedTest} for a chat without this guard, read from the turn's results. */
export function failedTestOfTurn(
  task: string,
  results: readonly { readonly name: string; readonly ok: boolean; readonly content?: unknown }[],
): string | undefined {
  const isWork = ordersWork(task) || results.some(({ name, ok }) => ok && WORKSPACE_MUTATION_TOOLS.has(name.toLowerCase()));
  const failed = isWork ? lastFailedTest(results) : undefined;
  return failed === undefined ? undefined : shownCommand(failed);
}

export function createImplementationProgressGuard(
  task: string,
  options: ImplementationProgressGuardOptions = {},
): ImplementationProgressGuard {
  // Only among words that read as conversation, which the second model was never asked about: no order loses its check.
  const takesBack = options.completionAudit === "proportional" && isConversationalTurn(task) && isTakeBack(task);
  const enabled = isImplementationTask(task) && !takesBack;
  const independentReviewEnabled = /\b(?:bug|fix|issue|regression|repair)\b/iu.test(task);
  const obligations = implementationBehaviorObligations(task);
  const hasOneCheck = options.completionAudit === "proportional";
  // One reproducer witnesses one behavior. A request that lists several (one obligation per line, conjoined
  // imperatives as in "fix X and add flag Y", or further behaviors in one clause as in "so it handles unicode and also
  // empty strings") is reminded of each, and red→green stands for none of them.
  const proportional = hasOneCheck
    && obligations.length <= 1
    && implementationActionClauseCount(task) <= 1
    && implementationBehaviorClauseCount(task) <= 1;
  const redGreen = createRedGreenEvidenceTracker(
    options.workspaceRoot !== undefined ? { workspaceRoot: options.workspaceRoot } : {},
  );
  /** A file was changed, also in a turn whose words do not read as implementation work. */
  let hasChange = false;
  let hasChangedCode = false;
  /** A test failed before the first edit, or passed after it. */
  let hasTested = false;
  const isDocument = (path: string): boolean => TEXT_FILE.test(path) || (!independentReviewEnabled && PAGE_OR_DATA_FILE.test(path));
  let failedTest: string | undefined;
  let mutationObserved = false;
  let completionGateIssued = false;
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
      } else if (!onlyLooks(result)) readCommands = undefined;
      const isMutation = result.ok && !contentReportsFailure(result.content) && WORKSPACE_MUTATION_TOOLS.has(result.name.toLowerCase());
      if (isMutation) {
        hasChange = true;
        const paths = workspaceMutation(result, options.workspaceRoot)?.paths ?? [];
        hasChangedCode ||= paths.length === 0 || !paths.every(isDocument);
      }
      if (observation === "failed") failedTest = commandText({ name: result.name, ok: true, content: result.content });
      else if (observation === "passed" || mayHoldATestRun(result)) failedTest = undefined;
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
      if (!enabled) return undefined;
      if (mutationObserved) {
        hasTested ||= observation === "passed";
        if (hasOneCheck || verificationGateIssued || !result.ok || !isTestExecution(result.name, result.detail, result.content)) {
          return undefined;
        }
        verificationGateIssued = true;
        return progressNotice(toolResultsWithoutMutation, "verification", obligations);
      }
      if (isMutation) {
        mutationObserved = true;
        hasTested = proportional && redGreen.hasReproducer() && redGreen.voided() === undefined;
        if (proportional) return undefined;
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
    isTestedRepair() {
      return hasOneCheck && independentReviewEnabled && !takesBack && hasTested && hasChangedCode;
    },
    completionContinuation(_answer) {
      const isOwed = independentReviewEnabled && !hasOneCheck && verificationGateIssued;
      if (!isOwed || completionContinuationIssued) return undefined;
      completionContinuationIssued = true;
      return {
        modelInstruction: [
          "[implementation completion continuation]",
          "Run a fresh-context implementation critic pass. The prior assistant/tool transcript is intentionally omitted; do not trust its answer or assume the candidate patch is complete merely because its visible suite passed.",
          originalTaskBlock(task),
          obligationBlock(obligations),
          "Treat the current workspace as an untrusted candidate. Start with its diff against HEAD and the narrow source/tests it changes; do not repeat broad repository orientation.",
          "Build a compact requirement/evidence ledger and audit each row independently. Every row needs a focused regression that distinguishes the untouched baseline from the candidate; baseline-failing evidence for one row cannot satisfy another row, and a production diff that only restates existing behavior is not evidence.",
          "What the original task says about tests comes first. Leave every test it tells you not to change as it is, and use the existing suite and checks you do not keep as evidence for those rows. A new test it asks for is still required.",
          "General rules require generalized evidence. When inputs admit equivalent or repeated forms, a single concrete example is insufficient: use at least one symbolic or parameterized representative in addition to the literal case. For symbolic/math code, check normalized equivalents, arbitrary periodic or shift parameters, and neighboring assumptions such as positive, nonnegative, and zero. For other domains, use parameterized syntax, state-transition, boundary, and error variants.",
          `Keep this critic bounded: by ${IMPLEMENTATION_AUDIT_NUDGE_AT} completed tool results you must be editing or running the distinguishing regression; after ${IMPLEMENTATION_AUDIT_ESCALATE_AT}, do not start new inspection.`,
          "Make any missing production/test edits the original task allows, inspect the final diff against HEAD, and rerun the focused verification. Finish with the corrected result, not a restatement of the prior answer.",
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
    failedTest() {
      return failedTest !== undefined && (hasChange || ordersWork(task)) ? shownCommand(failedTest) : undefined;
    },
    hasChangedCode() {
      return hasChangedCode && !takesBack;
    },
    takesBack() {
      return takesBack;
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
