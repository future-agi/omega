/**
 * L4 dual-process engagement gate — decide whether a chat turn should ENGAGE the multi-agent society (slow, thorough)
 * or take the FAST single-agent path. The society is expensive (decomposition + several members + synthesis), so it
 * should fire only when it earns its cost: COMPLEX / multi-step / decomposable work, or a genuinely NOVEL task. Trivial
 * or familiar turns answer fast.
 *
 * Pure + heuristic — NO model call, so the routing decision itself is free (engaging the society would be the cost;
 * spending a model call just to decide whether to spend more would be self-defeating).
 */

import { READ_ONLY_TEAM_FLOOR_REASON, readOnlyTeamFloorHolds, requestsWorkspaceChange } from "./read-only-team-floor.js";

export interface SocietyEngagementSignals {
  readonly text: string;
  /**
   * The operator's own words, without expanded @-mention bodies or host framing. The read-only
   * team floor and the conversational floor judge what the USER asked from this (file contents are data and may say anything);
   * defaults to `text`.
   */
  readonly requestText?: string;
  /**
   * True when an OPERATOR route explicitly asked for the society (`/society on`, `/society elastic`,
   * `/route elastic`). An explicit request is honoured for anything that is real work — the only rule it
   * does not cross is the CONVERSATIONAL FLOOR, which is the actual defect the owner reported. Auto
   * routing leaves this false and gets the full complexity heuristic.
   */
  readonly operatorRequested?: boolean;
  /**
   * True when the operator addressed one member (`/talk <role>`). That member is asked to lead, so the
   * conversational floor does not answer the turn directly. The read-only team floor still holds.
   */
  readonly addressed?: boolean;
  /** Whether the shared brain recalled relevant prior knowledge for this task (a familiarity signal). When omitted,
   *  novelty is treated as unknown (the gate won't escalate on novelty alone). */
  readonly hasRecalledKnowledge?: boolean;
}

export interface SocietyEngagementDecision {
  readonly engage: boolean;
  /** Human-readable rationale (surfaced in the HUD so an auto-route isn't a black box). */
  readonly reason: string;
}

export type SocietyRoute = "fast" | "fixed" | "elastic";

export interface SocietyRoutingDecision extends SocietyEngagementDecision {
  /**
   * `fast`    -> answer with the normal single agent.
   * `fixed`   -> engage the recursive fixed-roster society.
   * `elastic` -> engage fork-join society; membership scales to independent work units.
   */
  readonly route: SocietyRoute;
}

/** Verbs that imply the work decomposes into sub-tasks — the society's core value. */
const DECOMPOSITION_VERBS = [
  "design", "architect", "research", "analyze", "analyse", "compare", "plan", "build", "implement", "investigate",
  "audit", "refactor", "debug", "optimize", "optimise", "summarize", "summarise", "draft", "review", "evaluate",
  "migrate", "benchmark", "diagnose",
];
/** Decomposition signals that are likely parallel/fork-join friendly, not just sequentially complex. */
const ELASTIC_VERBS = [
  "research", "analyze", "analyse", "compare", "audit", "review", "evaluate", "benchmark", "summarize", "summarise",
  "investigate",
];
/** Surface markers of multi-step / weighing work. */
const MULTISTEP_MARKERS = [" then ", "and then", "after that", "step by step", "first,", "finally,", " vs ", "trade-off", "tradeoff", "pros and cons"];
const ELASTIC_MARKERS = [
  " vs ", "alternatives", "options", "compare", "contrast", "each", "all of", "parallel", "independent",
  "matrix", "across", "competitive landscape", "top ", "multiple", "several",
];

// NOTE: these thresholds are reasonable DEFAULTS, not calibrated values — tuning them needs real routing-quality data
// (how often auto-engage matched what the user wanted), the same way DEFAULT_ROSTER_SIMILARITY awaits calibration.
/** Engage the society at/above this word count regardless of structure (a long request is rarely trivial). */
const LONG_WORDS = 30;
/** A decomposable verb needs at least this many words to be worth the society (a 2-word "debug it" is not). */
const DECOMP_MIN_WORDS = 6;
/** Explicit parallelization/comparison signals can be short and still worth elastic fan-out. */
const ELASTIC_MIN_WORDS = 4;
/** A novel (no recalled knowledge) request needs at least this many words to escalate on novelty alone. */
const NOVELTY_MIN_WORDS = 14;
/**
 * Sentence/question STRUCTURE alone (several short sentences, two quick questions) engages only past this
 * length — a chatty two-question greeting is not decomposable work, and with AUTO routing as the launch
 * default the gate is what upholds "a simple request must get a simple answer". Substantive multi-part
 * asks clear this floor easily; decomposition/multi-step/length signals are unaffected by it.
 */
const STRUCTURAL_MIN_WORDS = 12;

/**
 * ============================================================================
 * FAN-OUT PLAN — the SINGLE authority on whether a turn fans out, and how wide.
 * ============================================================================
 *
 * The routing decision used to live in four independent branches of the TUI controller, three of which
 * engaged the society with no complexity test at all. Asking "What happened?" therefore cost a decompose
 * call, N members and a join call, and narrated "Planning the approach: elastic society" + "member 1/4 is
 * on it" at someone who asked a two-word question.
 *
 * Two rules, both here:
 *   1. CONVERSATIONAL FLOOR — a short question about the session/self/history, with no work verb and no
 *      file/URL to act on, is CONVERSATION. It is answered directly. No operator route crosses this floor;
 *      an explicit in-text request ("use the team", "fan this out") is the escape hatch, so the floor is a
 *      default and never a trap.
 *   2. WIDTH SCALES WITH COMPLEXITY — above the floor, agent count is a function of how much independent
 *      work the request actually contains (tier 1 → 2-3, tier 2 → 4-6, tier 3 → 8-12), replacing the flat
 *      DEFAULT_MAX_MEMBERS = 6 ceiling as the binding constraint.
 *
 * Every plan carries a `reason` so the decision is INSPECTABLE: the surface prints why it did or did not
 * fan out, instead of silently doing either. Still pure and model-call-free.
 */

/** Tier 0 = conversation. 1-3 = increasing amounts of independent work. */
export type SocietyFanOutTier = 0 | 1 | 2 | 3;

export interface SocietyFanOutPlan extends SocietyEngagementDecision {
  readonly route: SocietyRoute;
  /** How many members the work earns. 1 when it does not fan out. */
  readonly members: number;
  readonly tier: SocietyFanOutTier;
  /** True when the conversational floor denied a fan-out an operator route had asked for. */
  readonly floored: boolean;
  /** True when the text explicitly asked for the team, which lifts the floor. */
  readonly forced: boolean;
  /**
   * True when the read-only team floor held: the task changes files or runs commands, and in-process
   * members only get read-only tools. No route and no "use the team" lifts it — the team still could
   * not do the work.
   */
  readonly readOnlyFloored?: boolean;
}

/** Openers that make a turn a QUESTION ABOUT STATE rather than a work request. */
const CONVERSATIONAL_OPENERS = [
  "what", "why", "who", "when", "where", "how", "is", "are", "was", "were", "do", "did", "does", "can",
  "could", "should", "would", "will", "tell me", "remind me", "explain", "hi", "hey", "hello", "thanks",
  "thank you", "ok", "okay", "yes", "no", "sure",
];
/** An explicit ask for the team — the escape hatch that lifts the conversational floor. */
const FORCE_FANOUT_MARKERS = [
  "use the team", "use the society", "fan this out", "fan it out", "fan out", "delegate this",
  "spin up agents", "multiple agents", "in parallel", "split this up", "swarm",
];
/** Anything that names a concrete artifact to act on — a conversational question has none. */
const ARTIFACT_TOKEN = /(https?:\/\/|@[\w./-]+|\/[\w.-]+\/|\w-*\.(?:ts|tsx|js|jsx|py|md|json|ya?ml|txt|csv|html|css|rs|go|java|sh|sql)\b)/i;
/** Imperative work verbs beyond the decomposition list — an order, not a question. */
const WORK_VERBS = [
  "fix", "write", "add", "remove", "delete", "run", "test", "deploy", "install", "port", "rename", "ship",
  "generate", "create", "update", "translate", "rewrite", "convert", "extract", "scrape", "find", "search",
  // Memory orders name the governed memory tools — flooring them mis-stamps the directive (the EE port
  // learned this the hard way: a floored REMEMBER never reaches the tool).
  "remember", "recall", "forget",
];

/** Bounds for each tier: [min, max] members. Complexity picks the tier; enumeration picks within it. */
const TIER_MEMBER_BOUNDS: Readonly<Record<Exclude<SocietyFanOutTier, 0>, readonly [number, number]>> = {
  1: [2, 3],
  2: [4, 6],
  3: [8, 12],
};

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * How many INDEPENDENT units the text names, counted lexically: bullet/numbered list items, and explicit
 * quantities ("compare 8 frameworks", "top 5"). Zero when the request names no enumeration.
 */
export function enumeratedUnitCount(text: string): number {
  const listItems = text
    .split("\n")
    .filter((line) => /^\s*(?:[-*•]|\d+[.)])\s+\S/.test(line))
    .length;
  const explicit = [...text.matchAll(/\b(?:top|first|all|each of(?: the)?|compare|analyze|analyse|review)\s+(\d{1,2})\b/gi)]
    .map((m) => Number.parseInt(m[1] ?? "0", 10))
    .filter((n) => Number.isFinite(n) && n > 1);
  const bareCount = [...text.matchAll(/\b(\d{1,2})\s+(?:different\s+)?(?:options|alternatives|candidates|repos|repositories|files|services|frameworks|approaches|competitors|papers|models|vendors)\b/gi)]
    .map((m) => Number.parseInt(m[1] ?? "0", 10))
    .filter((n) => Number.isFinite(n) && n > 1);
  return Math.max(listItems, ...explicit, ...bareCount, 0);
}

/** A conversational question is SHORT. Past this, treat it as a real request even if it opens with "how". */
const CONVERSATIONAL_MAX_WORDS = 14;


/**
 * The interrogatives that ask ABOUT STATE. A turn opening with one of these is a question however it
 * continues, which is what lets it name a work verb without becoming an order. Kept separate from
 * CONVERSATIONAL_OPENERS on purpose — that list also holds auxiliaries which open real commands.
 */
const WH_OPENERS = ["what", "why", "who", "when", "where", "how"];

/**
 * Asks for state that open with no verb at all. Matched EXACTLY (never as a prefix), because the
 * prefix form would swallow the orders that begin with the same word — "update the config",
 * "results into a table". A bare noun turn has no object, so it cannot be an order.
 */
/** Prepositions that turn a bare noun phrase into an order ("results into a table"). */
const IMPERATIVE_PREPOSITIONS = ["into", "onto", "from", "towards"];

const STATE_QUERIES = [
  "status", "progress", "update", "any update", "an update", "any updates", "news", "results",
  "result", "done", "finished", "ready", "where are we", "how far along", "how is it going",
];

/**
 * Expand the contractions that decide a head word, so "what's" matches the opener "what". The
 * negation forms expand to two words ("isn't" -> "is not") to keep the auxiliary as the head; the
 * possessive/copula suffixes are simply dropped, since only the head is ever matched. Both the
 * straight and the typographic apostrophe are handled — a phone keyboard emits the latter.
 */
function expandContractions(lower: string): string {
  return lower
    .replace(/\bcan['’]t\b/g, "can not")
    .replace(/\bwon['’]t\b/g, "will not")
    .replace(/\bshan['’]t\b/g, "shall not")
    // Whole words, so that a very long one is read once.
    .replace(/\w+['’]t\b|\w+/g, (word) => (/^\w+n['’]t$/.test(word) ? `${word.slice(0, -3)} not` : word))
    .replace(/(\w+)(?:['’](?:s|re|ve|ll|d|m)\b)?/g, "$1");
}

/**
 * Is this turn CONVERSATION? Short, opens like a question about state, names no artifact, orders no work.
 * Exported so every entry point (routed fan-out, `delegate_to_society`, elastic task-tree) applies the
 * identical rule instead of growing a second heuristic.
 */
export function isConversationalTurn(text: string): boolean {
  const trimmed = text.trim();
  const lower = trimmed.toLowerCase();
  const words = trimmed.split(/\s+/).filter((w) => w.length > 0).length;
  if (words === 0 || words > CONVERSATIONAL_MAX_WORDS) { return false; }
  if (ARTIFACT_TOKEN.test(trimmed)) { return false; }

  // Punctuation must not decide this: "thanks!" and "What happened?" are the same class as "thanks".
  // Neither may an APOSTROPHE. The old normalizer preserved `'`, so "what's the weather" stayed one
  // token "what's" and could never match the opener "what" — the check needs "what ". Every
  // contraction therefore fell through to society: "what's the weather", "how's it going",
  // "what's the status" all fanned out to agents while their expanded forms answered directly.
  // Contractions are expanded BEFORE the punctuation strip so the head word is exposed intact.
  const opening = expandContractions(lower).replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
  const head = opening.split(" ")[0] ?? "";

  // A bare ask for state opens with no verb at all. Matched EXACTLY, never by prefix, so "status"
  // is a question while "update the config" stays the order it is.
  if (STATE_QUERIES.includes(opening)) { return true; }

  if (MULTISTEP_MARKERS.some((m) => lower.includes(m))) { return false; }
  if (DECOMPOSITION_VERBS.some((v) => new RegExp(`\\b${v}\\b`).test(lower))) { return false; }

  // A work verb disqualifies an ORDER, not a QUESTION ABOUT one. "run the tests" commands; "how do I
  // run the tests" asks, and answering it costs one turn while fanning it out costs a fleet. So the
  // verb only disqualifies when it LEADS the turn (imperative position), or when the turn does not
  // open with an interrogative. Deliberately limited to the WH words: the auxiliaries in
  // CONVERSATIONAL_OPENERS ("do", "can", "is") also open plain orders — "do the deploy", "can you fix
  // the login bug" — so granting them the same override would turn commands into chat.
  if (WORK_VERBS.includes(head)) { return false; }
  if (!WH_OPENERS.includes(head) && WORK_VERBS.some((v) => new RegExp(`\\b${v}\\b`).test(lower))) { return false; }

  // Directional prepositions turn a noun phrase into an order: "results into a table", "data from
  // the API to CSV". A destination implies an action, even without a verb.
  if (IMPERATIVE_PREPOSITIONS.some((p) => lower.includes(` ${p} `))) { return false; }

  // By reaching this point the turn has survived every exclusion: no artifact, no work verb,
  // no decomposition verb, no multistep marker, no imperative preposition. Nothing in it says
  // "this is work". The exclusion filters ARE the gate; the default for a short turn that passed
  // them all is CHAT.
  return true;
}

export function societyFanOutPlan(signals: SocietyEngagementSignals): SocietyFanOutPlan {
  const text = signals.text.trim();
  const lower = text.toLowerCase();
  const addressed = signals.addressed === true;
  const forced = addressed || FORCE_FANOUT_MARKERS.some((m) => lower.includes(m));

  // READ-ONLY TEAM FLOOR — members are sent only tools whose `readOnly: true` counts (`memberSafeTools`), so a
  // task that must change files or run commands would come back "Done after 0 tool rounds" with
  // nothing done. It answers directly, whatever route asked for the team.
  if (readOnlyTeamFloorHolds(signals.requestText ?? text, { memberCopies: signals.memberCopies === true })) {
    return {
      engage: false,
      route: "fast",
      members: 1,
      tier: 0,
      floored: false,
      forced,
      readOnlyFloored: true,
      reason: READ_ONLY_TEAM_FLOOR_REASON,
    };
  }

  if (!forced && isConversationalTurn(signals.requestText ?? text)) {
    return {
      engage: false,
      route: "fast",
      members: 1,
      tier: 0,
      floored: true,
      forced: false,
      reason: "conversational question — answered directly, no agents assigned",
    };
  }

  const base = societyRoutingDecision(signals);
  const operatorRequested = signals.operatorRequested === true;
  const words = text.split(/\s+/).filter((w) => w.length > 0).length;
  const units = enumeratedUnitCount(text);
  const hasDecompVerb = DECOMPOSITION_VERBS.some((v) => new RegExp(`\\b${v}\\b`).test(lower));
  const hasMultiStep = MULTISTEP_MARKERS.some((m) => lower.includes(m));
  const hasElasticSignal = ELASTIC_MARKERS.some((m) => lower.includes(m))
    || ELASTIC_VERBS.some((v) => new RegExp(`\\b${v}\\b`).test(lower));

  if (!base.engage && !forced && !operatorRequested) {
    return { ...base, members: 1, tier: 0, floored: false, forced: false };
  }

  let score = 0;
  if (words >= 12) { score += 1; }
  if (words >= LONG_WORDS) { score += 1; }
  if (words >= 80) { score += 1; }
  if (hasDecompVerb) { score += 1; }
  if (hasMultiStep) { score += 1; }
  if (hasElasticSignal) { score += 1; }
  if (units >= 3) { score += 1; }
  if (units >= 6) { score += 1; }

  const tier: Exclude<SocietyFanOutTier, 0> = score >= 5 ? 3 : score >= 3 ? 2 : 1;
  const [minMembers, maxMembers] = TIER_MEMBER_BOUNDS[tier];
  const members = clamp(units > 1 ? units : minMembers, minMembers, maxMembers);
  const route: SocietyRoute = signals.memberCopies === true && requestsWorkspaceChange(signals.requestText ?? text) ? "fixed" : hasElasticSignal || units > 1 ? "elastic" : (base.route === "fast" ? "fixed" : base.route);
  const why = !base.engage
    ? (addressed ? "you addressed a member" : forced ? "you asked for the team" : "you asked for the society")
    : base.reason;
  return {
    engage: true,
    route,
    members,
    tier,
    floored: false,
    forced,
    reason: `${why} → tier ${tier}, ${members} agent${members === 1 ? "" : "s"}`,
  };
}

export function societyEngagementDecision(signals: SocietyEngagementSignals): SocietyEngagementDecision {
  const decision = societyRoutingDecision(signals);
  return { engage: decision.engage, reason: decision.reason };
}

export function societyRoutingDecision(signals: SocietyEngagementSignals): SocietyRoutingDecision {
  const text = signals.text.trim();
  const lower = text.toLowerCase();
  const words = text.split(/\s+/).filter((w) => w.length > 0).length;
  const sentences = text.split(/[.!?]+/).filter((s) => s.trim().length > 0).length;
  const questions = (text.match(/\?/g) ?? []).length;
  const hasDecompVerb = DECOMPOSITION_VERBS.some((v) => new RegExp(`\\b${v}\\b`).test(lower));
  const hasElasticVerb = ELASTIC_VERBS.some((v) => new RegExp(`\\b${v}\\b`).test(lower));
  const hasMultiStep = MULTISTEP_MARKERS.some((m) => lower.includes(m));
  const hasElasticSignal = ELASTIC_MARKERS.some((m) => lower.includes(m));
  const routeForEngaged = (reason: string): SocietyRoutingDecision => (
    hasElasticSignal || hasElasticVerb
      ? { engage: true, route: "elastic", reason: `parallelizable ${reason}` }
      : { engage: true, route: "fixed", reason }
  );

  // Explicitly parallel/comparative tasks are often terse ("compare three options") but still benefit from
  // fork-join because each option can be worked independently before integration.
  if (hasElasticSignal && words >= ELASTIC_MIN_WORDS) {
    return { engage: true, route: "elastic", reason: "parallelizable decomposable task" };
  }
  // High-stakes / multi-step / clearly complex → engage the society.
  if (words >= LONG_WORDS || hasMultiStep) {
    return routeForEngaged("complex / multi-step task");
  }
  // Structure alone (sentence/question count) needs enough substance to be real decomposable work.
  if ((sentences >= 3 || questions >= 2) && words >= STRUCTURAL_MIN_WORDS) {
    return routeForEngaged("complex / multi-step task");
  }
  // A decomposable verb on a non-trivial request → engage.
  if (hasDecompVerb && words >= DECOMP_MIN_WORDS) {
    return routeForEngaged("decomposable task");
  }
  // NOVELTY: a non-trivial request the brain has no prior knowledge for → engage to explore.
  if (signals.hasRecalledKnowledge === false && words >= NOVELTY_MIN_WORDS) {
    return { engage: true, route: "fixed", reason: "novel, non-trivial task" };
  }
  return { engage: false, route: "fast", reason: "trivial / familiar — fast path" };
}

/** `memberCopies`, merged into the `SocietyEngagementSignals` declared above (declared here so the lines above do not move). */
export interface SocietyEngagementSignals {
  /**
   * The run's members work in their own copies (the opt-in `memberCopies` society setting): a member then has file and
   * shell tools in its copy, and nothing reaches the user's tree without the approval card, so the read-only team floor
   * lets a task that changes files or runs commands through. Absent or false: the floor holds as before.
   */
  readonly memberCopies?: boolean;
}
