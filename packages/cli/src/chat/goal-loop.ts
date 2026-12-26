/**
 * W4-04 — Standing `/goal` loop: a pure, bounded, consent-gated controller for objective-driven
 * auto-continue. `/goal run "<objective>" [--max-iterations N] [--max-tokens T]` runs ONE real model
 * turn per iteration toward the objective, receipted per iteration, and auto-stops the moment the
 * objective is met, the model reports itself blocked, or a budget is exhausted. CONSENT-GATED (never
 * arms itself — only an explicit `/goal run`; every stop visible), BOUNDED ONLY BY THE PERSON (`N` and `T` hold
 * exactly; without them it goes on until it is met, blocked or stalled), STALL-SAFE (turns without work, and steps that
 * bring nothing new, stop it with a visible receipt), HONEST (receipts carry the REAL per-turn + cumulative
 * token spend the caller feeds from provider usage — 0 when none).
 *
 * Pure state + transitions + formatting (no Ink/io/timers). The live controller owns the wiring: it
 * submits `nextIterationPrompt()` through the SAME turn path a typed message uses (respecting
 * turnEpoch + settledTurn), and calls `recordSettledIteration()` on each genuine settle.
 */

export const GOAL_LOOP_PROTOCOL = "omega-chat-goal-loop/v0";
/** Consecutive no-tool iterations that prove a loop is not making operational progress. */
export const GOAL_LOOP_STALL_ITERATIONS = 2;
/** So many rounds in a row in which no step did or found anything new pause the goal. */
export const GOAL_LOOP_ROUNDS_WITHOUT_NEWS = 5;
/** Sentinels the iteration prompt asks the model to end with; detection is tolerant (also plain phrases). */
export const GOAL_LOOP_DONE_SENTINEL = "[[goal-met]]";
export const GOAL_LOOP_BLOCKED_SENTINEL = "[[goal-blocked]]";

const START_VERBS: ReadonlySet<string> = new Set(["run", "start", "loop"]);
const STOP_VERBS: ReadonlySet<string> = new Set(["stop", "halt", "cancel"]);
/**
 * `/goal status` and `/goal show` are READS. Only the exact one-word form (optionally with `--json`)
 * counts: "/goal show the dashboard faster" is still a goal. Before this, the word fell through to
 * the passive set, so `/goal status` made the literal "status" the session goal and every later
 * prompt carried "Active goal: status".
 */
const STATUS_VERBS: ReadonlySet<string> = new Set(["status", "show"]);
/** Only the one word: "/goal resume the work on the parser" is a goal. */
const RESUME_VERB = "resume";

export type GoalLoopStopReason =
  | "objective-met"
  | "objective-unverified"
  /** The model says that it is met, and the second look could not be done: nobody has judged it. */
  | "objective-unchecked"
  | "blocked"
  | "max-iterations"
  | "token-budget"
  | "stalled"
  /** {@link GOAL_LOOP_ROUNDS_WITHOUT_NEWS} rounds changed nothing. */
  | "nothing-new"
  | "turn-failed"
  | "stopped"
  | "interrupted";

/** How an iteration ended, read from the model's reply (never a claim the loop invents). */
export type GoalIterationOutcome = "met" | "unverified" | "unchecked" | "blocked" | "continue";

export interface GoalLoopBudget {
  /** Hard iteration cap (≥1), exactly as the operator named it; undefined = no number of iterations. */
  readonly maxIterations?: number;
  /** Optional cumulative token budget across the loop; undefined = none. */
  readonly maxTokens?: number;
}

export interface GoalLoopStartInput {
  readonly objective: string;
  readonly budget: GoalLoopBudget;
  /** Session-cumulative token total at start — the baseline the loop measures its spend against. */
  readonly tokensAtStart: number;
}

export interface GoalLoopSettleInput {
  /** The just-settled iteration's reply (drives met/blocked/stall detection). */
  readonly assistantText: string;
  /** Number of tool calls made by this turn; omitted means the caller cannot assess no-work stalls. */
  readonly toolCalls?: number;
  /** Session-cumulative token total now — delta from the baseline is the loop's spend. */
  readonly tokensNow: number;
  /** True when the iteration's turn errored — the loop stops rather than re-fail into the budget. */
  readonly turnFailed?: boolean;
  /** The iteration ended because its steps brought nothing new. */
  readonly stalled?: boolean;
  /** Whether a step of this iteration did or found something new; omitted means the caller cannot tell. */
  readonly hasNews?: boolean;
  /** Caller-captured identity of this turn's output; a mismatched receipt cannot certify this goal. */
  readonly currentRunId?: string | undefined;
  readonly runOutput?: { readonly id: string; readonly metadata?: Readonly<Record<string, unknown>> } | undefined;
}

export interface GoalLoopSnapshot {
  readonly active: boolean;
  readonly objective: string;
  readonly budget: GoalLoopBudget;
  readonly iterationsCompleted: number;
  readonly tokensSpent: number;
  readonly stopReason?: GoalLoopStopReason;
}

/** A parsed `/goal` loop command (only the loop verbs — passive `/goal <text>` parses to undefined). */
export type GoalLoopCommand =
  | { readonly kind: "start"; readonly objective: string; readonly budget: GoalLoopBudget }
  | { readonly kind: "start-error"; readonly message: string }
  | { readonly kind: "stop" }
  | { readonly kind: "resume" }
  /**
   * `passive: true` marks the explicit read verb (`/goal status|show`). With no loop running the caller
   * answers it with the passive session goal (bare `/goal`), not with "no goal loop is running".
   */
  | { readonly kind: "status"; readonly passive?: true };

/** Per-iteration receipt — the durable record that makes "what did the loop do, and when" answerable. */
export interface GoalLoopIterationReceipt {
  readonly protocol: typeof GOAL_LOOP_PROTOCOL;
  readonly kind: "iteration";
  readonly objective: string;
  readonly iteration: number;
  readonly maxIterations?: number;
  readonly outcome: GoalIterationOutcome;
  readonly tokensThisIteration: number;
  readonly tokensSpent: number;
  readonly maxTokens?: number;
  readonly decision: "continue" | "stop";
  readonly stopReason?: GoalLoopStopReason;
}

export interface GoalLoopStartReceipt {
  readonly protocol: typeof GOAL_LOOP_PROTOCOL;
  readonly kind: "start";
  readonly objective: string;
  readonly budget: GoalLoopBudget;
}

export interface GoalLoopStopReceipt {
  readonly protocol: typeof GOAL_LOOP_PROTOCOL;
  readonly kind: "stop";
  readonly objective: string;
  readonly iterationsCompleted: number;
  readonly tokensSpent: number;
  readonly stopReason: GoalLoopStopReason;
}

/** The outcome of feeding a settled iteration back in: the receipt + whether to run another turn. */
export interface GoalLoopSettleResult {
  readonly iteration: GoalLoopIterationReceipt;
  readonly action: "continue" | "stop";
  /** Present when continuing — the prompt to submit as the next real turn. */
  readonly nextPrompt?: string;
  /** Present when stopping — the stop receipt to render. */
  readonly stop?: GoalLoopStopReceipt;
}

export interface GoalLoop {
  readonly isActive: () => boolean;
  /** The chat was deleted: nothing of the goal is left, so `/goal resume` has none to go on with. */
  readonly forget: () => void;
  readonly snapshot: () => GoalLoopSnapshot;
  /** Arm the loop; the caller then submits `nextIterationPrompt()` as the first real turn. */
  readonly start: (input: GoalLoopStartInput) => GoalLoopStartReceipt;
  /** The prompt for the NEXT iteration (iterationsCompleted + 1). Undefined when inactive. */
  readonly nextIterationPrompt: () => string | undefined;
  /**
   * The text that should pick the workflow route for a submitted turn: the operator's objective when
   * `text` is this loop's pending iteration prompt, else undefined. The scaffold's own words
   * ("autonomous iteration", "blocked") are host text and must never escalate the turn to the
   * organism task tree (whose approval card an unattended loop would auto-deny every iteration).
   */
  readonly workflowRouteTextFor: (text: string) => string | undefined;
  /** Feed a settled iteration back: record it, decide continue/stop, return the receipt + next step. */
  readonly recordSettledIteration: (input: GoalLoopSettleInput) => GoalLoopSettleResult | undefined;
  /** Goes on with a goal that paused or was stopped before it was met; false when there is none. */
  readonly resume: (tokensNow: number) => boolean;
  /** Manual/Esc stop; the receipt when a loop was running, else undefined (a no-op stop). */
  readonly stop: (reason: GoalLoopStopReason) => GoalLoopStopReceipt | undefined;
}

/**
 * Parse a `/goal …` line into a loop command, or `undefined` when it is NOT one (bare `/goal`, or
 * `/goal <freeform>` that sets the passive session goal) — those fall through to the existing
 * operator `/goal` handler untouched. Only an explicit loop verb engages this module.
 */
export function parseGoalLoopCommand(line: string): GoalLoopCommand | undefined {
  const trimmed = line.trim();
  const tokens = trimmed.split(/\s+/);
  if (tokens[0]?.toLowerCase() !== "/goal") {
    return undefined;
  }
  const verb = tokens[1]?.toLowerCase();
  if (verb === undefined) {
    return undefined; // bare `/goal` — passive show
  }
  if (STOP_VERBS.has(verb)) {
    return { kind: "stop" };
  }
  if (STATUS_VERBS.has(verb) && tokens.slice(2).every((token) => token.toLowerCase() === "--json")) {
    return { kind: "status", passive: true };
  }
  if (verb === RESUME_VERB && tokens.length === 2) {
    return { kind: "resume" };
  }
  if (!START_VERBS.has(verb)) {
    return undefined; // `/goal <freeform>` — passive set
  }
  const rest = trimmed.slice(trimmed.toLowerCase().indexOf(verb, 5) + verb.length).trim();
  const { objectiveRaw, flags } = splitObjectiveAndFlags(rest);
  const budget = parseGoalLoopBudget(flags);
  if (budget.errors.length > 0) {
    return { kind: "start-error", message: budget.errors[0]! };
  }
  const objective = stripQuotes(objectiveRaw).trim();
  // A start verb with no objective is a status request when a loop is running (the caller decides),
  // so a bare verb never errors on the happy "is it running?" path.
  return objective.length === 0 ? { kind: "status" } : { kind: "start", objective, budget: budget.value };
}

/** Everything before the first `--flag` is the objective (so an unquoted multi-word objective works). */
function splitObjectiveAndFlags(rest: string): { readonly objectiveRaw: string; readonly flags: readonly string[] } {
  const tokens = rest.length === 0 ? [] : rest.split(/\s+/);
  const firstFlag = tokens.findIndex((t) => t.startsWith("--"));
  return firstFlag < 0
    ? { objectiveRaw: rest, flags: [] }
    : { objectiveRaw: tokens.slice(0, firstFlag).join(" "), flags: tokens.slice(firstFlag) };
}

/** Parse `--max-iterations N` / `--max-tokens T` (space- or `=`-separated). A number that is missing sets no limit. */
export function parseGoalLoopBudget(flags: readonly string[]): { readonly value: GoalLoopBudget; readonly errors: readonly string[] } {
  const errors: string[] = [];
  let maxIterations: number | undefined;
  let maxTokens: number | undefined;
  for (const [name, raw] of normalizeFlagPairs(flags)) {
    if (name === "--max-iterations" || name === "--iterations" || name === "-n") {
      const n = parsePositiveInt(raw);
      if (n === undefined) errors.push(`--max-iterations needs a positive whole number (got "${raw ?? ""}")`);
      else maxIterations = n;
    } else if (name === "--max-tokens" || name === "--tokens") {
      const t = parsePositiveInt(raw);
      if (t === undefined) errors.push(`--max-tokens needs a positive whole number (got "${raw ?? ""}")`);
      else maxTokens = t;
    } else {
      errors.push(`unknown option "${name}" — use --max-iterations N and/or --max-tokens T`);
    }
  }
  const value: GoalLoopBudget = {
    ...(maxIterations !== undefined ? { maxIterations } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {})
  };
  return { value, errors };
}

/** Fold `["--flag", "value"]` and `["--flag=value"]` alike into `[name, value]` pairs. */
function normalizeFlagPairs(flags: readonly string[]): ReadonlyArray<readonly [string, string | undefined]> {
  const pairs: Array<readonly [string, string | undefined]> = [];
  for (let i = 0; i < flags.length; i += 1) {
    const token = flags[i]!;
    if (!token.startsWith("-")) {
      continue; // a stray bare value (already consumed by a preceding flag, or noise)
    }
    const eq = token.indexOf("=");
    if (eq >= 0) {
      pairs.push([token.slice(0, eq).toLowerCase(), token.slice(eq + 1)]);
      continue;
    }
    const next = flags[i + 1];
    if (next !== undefined && !next.startsWith("-")) {
      pairs.push([token.toLowerCase(), next]);
      i += 1;
    } else {
      pairs.push([token.toLowerCase(), undefined]);
    }
  }
  return pairs;
}

function parsePositiveInt(raw: string | undefined): number | undefined {
  if (raw === undefined || !/^\d+$/.test(raw)) {
    return undefined;
  }
  const n = Number.parseInt(raw, 10);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

function stripQuotes(text: string): string {
  const t = text.trim();
  return t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")))
    ? t.slice(1, -1)
    : t;
}

// Read a settled iteration's reply for a stop signal. The sentinel is the reliable signal; plain
// phrases are a bonus (negation-guarded so "goal is NOT complete" never matches). "blocked" wins over
// "met" (a model hedging toward asking for input should pause).
export function detectGoalOutcome(assistantText: string): GoalIterationOutcome {
  const text = assistantText.toLowerCase();
  if (text.includes(GOAL_LOOP_BLOCKED_SENTINEL) || /\b(goal|objective)[\s-]+blocked\b/.test(text)) {
    return "blocked";
  }
  // Inspect the actual terminal line, never an earlier signal exposed by stripping an example.
  const lines = text.trimEnd().split(/\r?\n/);
  let openFence = "";
  let quotedParagraph = false;
  for (const line of lines) {
    quotedParagraph = line.trim() === "" ? false : quotedParagraph || /^ {0,3}>/.test(line);
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence !== null) {
      if (openFence === "" && (fence[1]![0] === "~" || !fence[2]!.includes("`"))) {
        openFence = fence[1]!;
      } else if (fence[1]![0] === openFence[0] && fence[1]!.length >= openFence.length
        && /^\s*$/.test(fence[2]!)) {
        openFence = "";
      }
    }
  }
  const lastLine = lines[lines.length - 1] ?? "";
  if (openFence !== "" || quotedParagraph || /^(?: {4}| *\t)/.test(lastLine)) {
    return "continue";
  }
  const terminal = lastLine.trimStart();
  const met =
    terminal === GOAL_LOOP_DONE_SENTINEL ||
    /(?:^|[.!?]\s+)(?:the\s+)?(goal|objective|task)\s+(?:(?:is|are|has|have|had|was|were|been|now|fully|already)\s+){0,3}(met|complete|completed|achieved|done)(?:\s+now)?[.!]?\s*$/.test(terminal);
  return met ? "met" : "continue";
}

interface MutableGoalState {
  objective: string;
  budget: GoalLoopBudget;
  iterationsCompleted: number;
  tokensBaseline: number;
  tokensSpent: number;
  consecutiveZeroToolCalls: number;
  roundsWithoutNews: number;
  previousReply?: string;
  stopReason?: GoalLoopStopReason;
}

const ownStatus = (receipt: unknown): unknown =>
  typeof receipt === "object" && receipt !== null && Object.hasOwn(receipt, "status") ? (receipt as { status?: unknown }).status : undefined;

function promptFor(state: MutableGoalState): string {
  const { maxIterations } = state.budget;
  return goalIterationPrompt({ objective: state.objective, iteration: state.iterationsCompleted + 1, ...(maxIterations !== undefined ? { maxIterations } : {}) });
}

function normalizeStallReply(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

/** Conservative similarity check: only substantial replies can trip the near-identical guard. */
function nearIdenticalReplies(previous: string | undefined, current: string): boolean {
  const normalized = normalizeStallReply(current);
  if (previous === undefined || normalized.length === 0 || previous.length === 0) return false;
  if (previous === normalized) return true;
  if (normalized.length < 80 || previous.length < 80) return false;
  const previousWords = new Set(previous.split(" "));
  const currentWords = new Set(normalized.split(" "));
  const overlap = [...previousWords].filter((word) => currentWords.has(word)).length;
  const union = new Set([...previousWords, ...currentWords]).size;
  return union > 0 && overlap / union >= 0.92;
}

export function createGoalLoop(): GoalLoop {
  let state: MutableGoalState | undefined;

  const snapshot = (): GoalLoopSnapshot =>
    state === undefined
      ? { active: false, objective: "", budget: {}, iterationsCompleted: 0, tokensSpent: 0 }
      : {
          active: state.stopReason === undefined,
          objective: state.objective,
          budget: state.budget,
          iterationsCompleted: state.iterationsCompleted,
          tokensSpent: state.tokensSpent,
          ...(state.stopReason !== undefined ? { stopReason: state.stopReason } : {})
        };

  const stopReceipt = (s: MutableGoalState, reason: GoalLoopStopReason): GoalLoopStopReceipt => ({
    protocol: GOAL_LOOP_PROTOCOL,
    kind: "stop",
    objective: s.objective,
    iterationsCompleted: s.iterationsCompleted,
    tokensSpent: s.tokensSpent,
    stopReason: reason
  });

  return {
    isActive: () => state !== undefined && state.stopReason === undefined,
    forget() {
      state = undefined;
    },
    snapshot,
    start(input) {
      state = {
        objective: input.objective,
        budget: input.budget,
        iterationsCompleted: 0,
        tokensBaseline: input.tokensAtStart,
        tokensSpent: 0,
        consecutiveZeroToolCalls: 0,
        roundsWithoutNews: 0
      };
      return { protocol: GOAL_LOOP_PROTOCOL, kind: "start", objective: input.objective, budget: input.budget };
    },
    nextIterationPrompt() {
      if (state === undefined || state.stopReason !== undefined) {
        return undefined;
      }
      return promptFor(state);
    },
    workflowRouteTextFor(text) {
      if (state === undefined || state.stopReason !== undefined) {
        return undefined;
      }
      return text === promptFor(state) ? state.objective : undefined;
    },
    recordSettledIteration(input) {
      if (state === undefined || state.stopReason !== undefined) {
        return undefined; // no active loop owns this settle
      }
      const s = state;
      s.iterationsCompleted += 1;
      const previousSpent = s.tokensSpent;
      // Provider-reported delta since the loop started; never negative (a reset/echo backend ⇒ 0).
      s.tokensSpent = Math.max(previousSpent, input.tokensNow - s.tokensBaseline);
      const tokensThisIteration = Math.max(0, s.tokensSpent - previousSpent);
      const repeatedReply = input.turnFailed !== true && input.toolCalls !== undefined
        && nearIdenticalReplies(s.previousReply, input.assistantText);
      const normalizedReply = normalizeStallReply(input.assistantText);
      if (normalizedReply.length > 0) s.previousReply = normalizedReply;
      else delete s.previousReply;
      s.consecutiveZeroToolCalls = input.turnFailed !== true && input.toolCalls === 0
        ? s.consecutiveZeroToolCalls + 1
        : 0;
      s.roundsWithoutNews = input.hasNews === false ? s.roundsWithoutNews + 1 : 0;
      const stalled = input.turnFailed !== true
        && (input.stalled === true || s.consecutiveZeroToolCalls >= GOAL_LOOP_STALL_ITERATIONS || repeatedReply);
      let outcome = input.turnFailed ? "continue" : detectGoalOutcome(input.assistantText);
      if (outcome === "met") {
        const output = input.runOutput;
        const receipt = output?.metadata?.adversarialVerification;
        const fields = receipt as Readonly<Record<string, unknown>>;
        const verified = receipt !== null && typeof receipt === "object" && !Array.isArray(receipt)
          && Object.hasOwn(fields, "status") && fields.status === "verified"
          && Object.hasOwn(fields, "mode") && (fields.mode === "injected" || fields.mode === "executed_spec");
        outcome = output !== undefined && output.id !== input.currentRunId ? "continue"
          : receipt === undefined ? "unverified" : verified ? "met"
          // Nobody has judged it: another round would end the same way, and the next one too, without a word to the person.
          : ownStatus(receipt) === "abstained" ? "unchecked" : "continue";
      }
      const reason = decideGoalStop({
        outcome,
        turnFailed: input.turnFailed === true,
        stalled,
        hasNoNews: s.roundsWithoutNews >= GOAL_LOOP_ROUNDS_WITHOUT_NEWS,
        iterationsCompleted: s.iterationsCompleted,
        tokensSpent: s.tokensSpent,
        ...s.budget
      });
      const iteration: GoalLoopIterationReceipt = {
        protocol: GOAL_LOOP_PROTOCOL,
        kind: "iteration",
        objective: s.objective,
        iteration: s.iterationsCompleted,
        outcome,
        tokensThisIteration,
        tokensSpent: s.tokensSpent,
        ...s.budget,
        decision: reason === undefined ? "continue" : "stop",
        ...(reason !== undefined ? { stopReason: reason } : {})
      };
      if (reason === undefined) {
        return {
          iteration,
          action: "continue",
          nextPrompt: promptFor(s)
        };
      }
      s.stopReason = reason;
      return { iteration, action: "stop", stop: stopReceipt(s, reason) };
    },
    resume(tokensNow) {
      if (state?.stopReason === undefined || state.stopReason === "objective-met") return false;
      const { stopReason: _paused, previousReply: _reply, ...rest } = state;
      // What was spent beside the goal in the meantime is not its own.
      state = { ...rest, tokensBaseline: tokensNow - rest.tokensSpent, consecutiveZeroToolCalls: 0, roundsWithoutNews: 0 };
      return true;
    },
    stop(reason) {
      if (state === undefined || state.stopReason !== undefined) {
        return undefined; // nothing running — a no-op stop; the caller says "no loop running"
      }
      state.stopReason = reason;
      return stopReceipt(state, reason);
    }
  };
}

// The stop decision for a completed iteration. A failed turn wins; only a correlated verified claim
// is met. Unverified completion and detected stalls stop explicitly; otherwise the budgets that the
// person named bite, iterations first.
export function decideGoalStop(input: {
  readonly outcome: GoalIterationOutcome;
  readonly turnFailed?: boolean;
  readonly stalled?: boolean;
  readonly hasNoNews?: boolean;
  readonly iterationsCompleted: number;
  readonly maxIterations?: number;
  readonly tokensSpent: number;
  readonly maxTokens?: number;
}): GoalLoopStopReason | undefined {
  if (input.turnFailed === true) return "turn-failed";
  if (input.outcome === "met") return "objective-met";
  if (input.outcome === "unverified") return "objective-unverified";
  if (input.outcome === "unchecked") return "objective-unchecked";
  if (input.outcome === "blocked") return "blocked";
  if (input.stalled === true) return "stalled";
  if (input.hasNoNews === true) return "nothing-new";
  if (input.maxIterations !== undefined && input.iterationsCompleted >= input.maxIterations) return "max-iterations";
  if (input.maxTokens !== undefined && input.tokensSpent >= input.maxTokens) return "token-budget";
  return undefined;
}

// The prompt for one iteration — a real user turn toward the objective. Restates the objective
// (context may have compacted), names the iteration and a cap if there is one, asks for ONE concrete step, and tells
// the model exactly how to end the loop early.
export function goalIterationPrompt(input: { readonly objective: string; readonly iteration: number; readonly maxIterations?: number }): string {
  const opener = input.iteration === 1 ? `Standing objective: ${input.objective}` : `Continue the standing objective: ${input.objective}`;
  return [
    opener,
    ``,
    `This is autonomous iteration ${input.iteration}${input.maxIterations === undefined ? "" : ` of at most ${input.maxIterations}`}. Take the single most useful next step toward the objective now — do the work, don't just plan it.`,
    `When the objective is fully achieved, end your reply with ${GOAL_LOOP_DONE_SENTINEL} on its own line.`,
    `If you are blocked and genuinely need my input to proceed, end your reply with ${GOAL_LOOP_BLOCKED_SENTINEL} and say what you need.`
  ].join("\n");
}
