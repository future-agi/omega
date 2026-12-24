import { matchesFrom, placeFinder, replaceMatches } from "../../forward-match.js";

export const NORMAL_TURN_CONTINUATION_PROTOCOL = "omega-tui-normal-turn-continuation/v1" as const;
export const NORMAL_TURN_CONTINUATION_ENV = "OMEGA_TUI_AUTO_CONTINUE" as const;
export const NORMAL_TURN_CONTINUATION_MAX_PASSES = 1;
export const NORMAL_TURN_GOAL_MET_MARKER = "[[omega-goal-met]]";
export const NORMAL_TURN_GOAL_OPEN_MARKER = "[[omega-goal-open]]";

type NormalTurnContinuationReason = "unfinished-steps" | "open-plan" | "open-todo";

export interface NormalTurnContinuationAssessment {
  readonly shouldContinue: boolean;
  readonly reason?: NormalTurnContinuationReason;
  readonly hint?: string;
}

export interface NormalTurnContinuationStop {
  readonly pass: number;
  readonly cap: number;
  readonly goalMet: boolean;
  readonly failed?: boolean;
}

const ACTIONABLE_TASK =
  /\b(?:add|analy[sz]e|build|change|complete|create|debug|do|fix|implement|make|migrate|modify|prepare|refactor|repair|replace|research|run|solve|update|write)\b/iu;
const NON_ACTIONABLE_TASK = /^(?:please\s+)?(?:explain|list|plan|suggest|what|which|why|how)\b/iu;
// A finished answer says "no remaining failures" or "all remaining tests pass", so bare words such as
// `remaining` are not a signal, and a negated phrase ("no unfinished work") is not one either.
const NOT_NEGATED = String.raw`\b(?=[a-z])(?<!\b(?:no|zero|nothing|none|without)\s+)`;
const UNFINISHED_STEP = new RegExp(
  String.raw`${NOT_NEGATED}(?:unfinished|incomplete|not\s+(?:yet\s+)?(?:done|complete|completed|finished)|still\s+(?:need|needs|remain)|left\s+to\s+(?:do|finish)|couldn['’]?t\s+(?:complete|finish)|unable\s+to\s+(?:complete|finish)|step\s+\d+\s+(?:remains?|is\s+(?:still\s+)?(?:open|pending|unfinished)))\b`,
  "iu",
);
const OPEN_WORK = new RegExp(
  String.raw`${NOT_NEGATED}(?:open|pending|remaining|outstanding|unresolved)\s+(?:work|task|step|item|todo|todo item|plan|change|request)s?\b`,
  "iu",
);
// The space in front of a marker and behind a heading stays on its own line, so each line is
// read once.
const CHECKBOX = /(?:^|\n)[^\S\n]*[-*+]\s*\[\s\]\s+\S/;
const TODO_HEADING =
  /^[^\S\n\r\u2028\u2029]*(?:todo|to-do|next\s+steps?|remaining\s+(?:work|steps?))(?:\s*:)?[^\S\n\r\u2028\u2029]*$/imu;
const PLAN_HEADING =
  /^[^\S\n\r\u2028\u2029]*(?:implementation\s+)?plan(?:\s*:)?[^\S\n\r\u2028\u2029]*$/imu;
// Two numbered steps. The text of the first may stand on a later line or be blank.
const NUMBERED_OPEN_STEP =
  /(?:^|\n)[^\S\n]*\d+[.)](?:\s+\S[^\n]*\n\s*|\s\n*[^\S\n]+\n\s*)\d+[.)]\s+[^\n]/u;
const STEP_PROGRESS = /\bsteps?\s+(\d+)\s*(?:of|\/)\s*(\d+)/giu;

/** "step 2 of 5" is progress only while the step is below the total; "step 5 of 5" is the last one. */
function stepInProgress(text: string): boolean {
  return [...text.matchAll(STEP_PROGRESS)].some((match) => Number(match[1]) < Number(match[2]));
}

function clean(text: string): string {
  return text.replace(/\r\n/gu, "\n").trim();
}

function actionableTask(task: string): boolean {
  const normalized = clean(task);
  return (
    normalized.length > 0 &&
    ACTIONABLE_TASK.test(normalized) &&
    !NON_ACTIONABLE_TASK.test(normalized)
  );
}

function hasOpenList(text: string): boolean {
  return (
    CHECKBOX.test(text) ||
    TODO_HEADING.test(text) ||
    (PLAN_HEADING.test(text) && NUMBERED_OPEN_STEP.test(text))
  );
}

/**
 * Conservative host-side signal for a normal turn that stopped before the requested work was done.
 * It deliberately requires either an explicit unfinished claim or an open list in an actionable
 * request; a generic "next steps" offer in an explanatory answer must not create a hidden loop.
 */
export function assessNormalTurnContinuation(
  task: string,
  answer: string,
): NormalTurnContinuationAssessment {
  const normalizedTask = clean(task);
  const normalizedAnswer = clean(answer);
  if (!actionableTask(normalizedTask) || normalizedAnswer.length === 0) {
    return { shouldContinue: false };
  }
  if (UNFINISHED_STEP.test(normalizedAnswer) || stepInProgress(normalizedAnswer)) {
    return {
      shouldContinue: true,
      reason: "unfinished-steps",
      hint: "The answer explicitly says that one or more requested steps remain unfinished.",
    };
  }
  if (hasOpenList(normalizedAnswer)) {
    const reason =
      TODO_HEADING.test(normalizedAnswer) || CHECKBOX.test(normalizedAnswer)
        ? "open-todo"
        : "open-plan";
    return {
      shouldContinue: true,
      reason,
      hint: "The answer contains an open plan or unchecked todo item.",
    };
  }
  if (OPEN_WORK.test(normalizedAnswer)) {
    return {
      shouldContinue: true,
      reason: "open-plan",
      hint: "The answer reports outstanding work instead of a completed task.",
    };
  }
  return { shouldContinue: false };
}

export function normalTurnContinuationEnabled(
  config: { readonly autoContinue?: boolean } | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const override = String(env[NORMAL_TURN_CONTINUATION_ENV] ?? "")
    .trim()
    .toLowerCase();
  if (override.length > 0) {
    if (["0", "false", "off", "no"].includes(override)) return false;
    if (["1", "true", "on", "yes"].includes(override)) return true;
  }
  return config?.autoContinue === true;
}

/** The quiet full-screen hint shown when an open answer is left for the operator. */
export function formatNormalTurnContinuationHint(): string {
  return "Steps remain open — send `continue` (automatic: OMEGA_TUI_AUTO_CONTINUE=on).";
}

export function normalTurnContinuationInstruction(input: {
  readonly task: string;
  readonly candidate: string;
  readonly assessment: NormalTurnContinuationAssessment;
  readonly pass: number;
  readonly cap: number;
}): string {
  return [
    "[goal-oriented normal-turn continuation]",
    `This is bounded continuation pass ${input.pass} of ${input.cap}. The candidate stopped before the user's stated goal was clearly complete.`,
    input.assessment.hint ??
      "Re-read the original task and finish any explicitly requested work that remains.",
    "Take the next concrete step now; do not ask the user to type continue and do not merely describe what they could do next.",
    "If the original task is now fully complete, end the response with [[omega-goal-met]] on its own line.",
    "If the bounded pass ends and work is still open, end the response with [[omega-goal-open]] on its own line.",
    "Return the complete replacement answer, without mentioning this continuation protocol.",
    "",
    "Original user task:",
    input.task.trim(),
    "",
    "Current candidate answer:",
    input.candidate.trim(),
  ].join("\n");
}

function withoutMarkerLines(text: string, marker: string): string {
  if (!text.includes(marker)) return text;
  const escaped = escapeRegExp(marker);
  const markerLine = new RegExp(`^\\s*${escaped}\\s*$`, "muy");
  // A line start can only begin a match when the next thing after the space is a marker that ends its line.
  const nextMarker = placeFinder(
    text,
    new RegExp(`${escaped}(?=[^\\S\\n\\r\\u2028\\u2029]*$)`, "gmu"),
  );
  const nextWord = placeFinder(text, /\S/g);
  const mayMatch = (start: number) => {
    const word = nextWord(start);
    return word < text.length && nextMarker(start) === word;
  };
  return replaceMatches(text, matchesFrom(text, /^/gm, markerLine, mayMatch), () => "");
}

export function stripNormalTurnContinuationMarker(answer: string): string {
  const withoutMet = withoutMarkerLines(answer, NORMAL_TURN_GOAL_MET_MARKER);
  return withoutMarkerLines(withoutMet, NORMAL_TURN_GOAL_OPEN_MARKER).trim();
}

export function normalTurnContinuationGoalMet(answer: string): boolean {
  const normalized = clean(answer);
  // The model's own report wins over the wording heuristic, and "still open" wins over "met".
  if (normalized.includes(NORMAL_TURN_GOAL_OPEN_MARKER)) return false;
  if (normalized.includes(NORMAL_TURN_GOAL_MET_MARKER)) return true;
  return !assessNormalTurnContinuation("complete the requested work", normalized).shouldContinue;
}

/** The answer to show and the stop receipt once the bounded pass settled, ran to the end or failed. */
export function settleNormalTurnContinuation(input: {
  readonly answer: string;
  readonly pass: number;
  readonly cap: number;
  readonly failed: boolean;
}): { readonly answer: string; readonly receipt: string } {
  const goalMet = !input.failed && normalTurnContinuationGoalMet(input.answer);
  return {
    answer: stripNormalTurnContinuationMarker(input.answer),
    receipt: formatNormalTurnContinuationStop({
      pass: input.pass,
      cap: input.cap,
      goalMet,
      ...(input.failed ? { failed: true } : {}),
    }),
  };
}

export function formatNormalTurnContinuationStart(input: {
  readonly pass: number;
  readonly cap: number;
  readonly reason: NormalTurnContinuationReason;
}): string {
  const reason =
    input.reason === "open-todo"
      ? "an open todo"
      : input.reason === "open-plan"
        ? "an open plan"
        : "unfinished requested steps";
  return `↻ continuing toward the goal (${input.pass}/${input.cap}) — ${reason} detected; press Esc to stop.`;
}

export function formatNormalTurnContinuationStop(input: NormalTurnContinuationStop): string {
  if (input.failed === true) {
    return `stopped: continuation pass failed; /continue to go on (cap ${input.pass}/${input.cap}).`;
  }
  return input.goalMet
    ? "stopped: goal met."
    : `stopped: cap reached, /continue to go on (${input.pass}/${input.cap}).`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
