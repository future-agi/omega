import type { ToolResult } from "@omega/core";
import { KnownCredentialMemoryWriteRefusedError } from "./known-credential-memory.js";
import { CHAT_MEMORY_POISON_REFUSAL } from "./learning-workflow.js";
import type { rememberVerifiedUserFact } from "./memory-operator.js";
import { savedFactLine } from "./remember-said.js";

/** Longer than this is a piece of work, not a fact. */
const LONGEST = 500;

/** The plain form of a verb: "always use tabs" is an order, "always returns null" is a complaint. */
const VERB =
  "(?:use|answer|reply|respond|write|run|ask|show|keep|add|put|start|end(?! up)|commit|format|prefer|check|test|explain|include|give|make|do|say|name|sort|call|speak|avoid|leave|tell)";
/** "Remember that file you wrote": a thing of the work at hand, and no fact follows. */
const THING =
  "(?:file|bug|thing|time|day|issue|error|test|commit|function|page|one|moment|place|problem|change|question|idea|code|line|message|button|branch|pr|ticket)";
const ORDERS = [
  new RegExp(
    `^remember\\s+that\\s+(?!${THING}\\b|\\S+\\s+(?:you|we|i|where|when|which|that)\\b)\\S+\\s+\\S`,
    "iu",
  ),
  /^remember\s+to\s(?=.*\b(?:each|every|always|whenever|next time|before you)\b)/iu,
  /^remember\s*[:,]\s*(?!remember)\S/iu,
  new RegExp(`^(?:always|never)\\s+${VERB}\\s`, "iu"),
  new RegExp(
    `^(?:from now on|going forward)\\s*,?\\s+(?:(?:please|you|we|i|want|should|must|will|always|never|only|just|do not|don't|to)\\s+)*(?:${VERB}|be)\\s`,
    "iu",
  ),
];
/** "..., fix it": the message is about the work at hand. */
const WORK_NOW =
  /(?:[,;:]|\b(?:and|then|so))\s*(?:(?:and|then|now|please|so)\s+)*(?:fix|repair|correct|write|make|bring|change|delete|remove|revert|review|update|rename|look|find|debug|undo|add)\b/iu;
const LEAD = /^(?:remember|from now on|going forward)\s*[,:]?\s*/iu;
const GREETING = /^(?:(?:ok|okay|hey|hi|please|pls)[,!.\s]+)+/iu;
/** The end of a sentence, and not the dot of "Mr." or "a.m.". */
const SENTENCE_END = /(?<=[\p{L}\p{N})"]{4}[.!])(?<!\b(?:prof|dept|approx|incl)\.)\s/iu;

/** A line break that does not begin the next item of a list. */
const NEXT_LINE = /\n(?!\s*(?:[-*•]|\d+[.)])\s)/u;

/**
 * What a message orders Omega to keep: "remember that ...", "always use ...", "from now on answer ...", when the whole
 * message is that order. Undefined for everything else: then the model decides, as for every other message. A missed fact
 * can be said again, a wrong one is read in every later chat.
 */
export function toldToRemember(message: string): string | undefined {
  const whole = message.trim();
  if (whole.length > LONGEST || whole.includes("?")) return undefined;
  const told = whole.replace(GREETING, "");
  if (NEXT_LINE.test(told) || SENTENCE_END.test(told) || WORK_NOW.test(told.replace(LEAD, "")))
    return undefined;
  if (!ORDERS.some((order) => order.test(told))) return undefined;
  return told.replace(/^remember(?:\s+that\b|\s*[:,])\s*/iu, "");
}

/** Whether the model tried its own `remember` in this turn. Saved, declined or refused: that decided it. */
export const decidedByModel = (results: readonly ToolResult[]): boolean =>
  results.some(({ name }) => name === "remember");

type Remembered = Awaited<ReturnType<typeof rememberVerifiedUserFact>>;

const holdsKey = (error: unknown): boolean =>
  error instanceof KnownCredentialMemoryWriteRefusedError ||
  (error instanceof Error &&
    Object.getOwnPropertyDescriptor(error, "code")?.value === "MEMORY_WRITE_BLOCKED");

export const PLAN_MODE_KEEPS_NOTHING = "Plan mode saves nothing. /remember keeps it.";

/** The one line about it: what is kept, for where and how to remove it; the first time also how to keep it everywhere. */
export function rememberedLine(
  saved: Remembered,
  { wasSaved = false, isFirst = false } = {},
): string {
  if (saved.line !== undefined) return saved.line;
  if (!saved.ok) {
    const refusal =
      saved.failure === "poison-blocked"
        ? CHAT_MEMORY_POISON_REFUSAL
        : holdsKey(saved.error)
          ? "it looks like a key or a password, and Omega keeps none in its memory."
          : saved.reason;
    return `Not saved for later chats: ${refusal ?? "the write was not confirmed. Try /remember <fact>."}`;
  }
  return `${savedFactLine(saved.content, wasSaved)}${isFirst ? " For every project, write it in the AGENTS.md of your Omega home." : ""}`;
}

const IMPLICIT_TASK_OR_QUESTION_START =
  /^(?:what|how|why|when|where|which|who|whose|whom|can|could|would|will|shall|should|do|does|did|is|are|was|were|have|has|had|write|implement|explain|compare|derive|show|fix|repair|debug|refactor|create|generate|delete|remove|revert|review|update|rename|look|find|search|check|list|help|tell|give|make|print|calculate|compute|convert|parse|sort|translate|summarize|run|build|deploy|test|please\s+(?:write|implement|explain|compare|derive|show|fix|debug|check|find|search|run|help|tell|give|make|review|update|delete|remove|create|summarize|translate))\b/iu;

const IMPLICIT_BUG_OR_TRANSIENT =
  /\b(?:fails?|failing|crashes?|crashing|broken|bug|bugs|error|errors|exception|404|500|502|503|returns?\s+(?:null|undefined|0|false)|does\s+not\s+work|doesn['’]t\s+work|not\s+working|is\s+down|timed?\s+out)\b/iu;

const IMPLICIT_PREFERENCE_RE =
  /^(?:i|we)\s+(?:prefer|like|dislike|hate|avoid|want|usually|always|never)\b/iu;

const IMPLICIT_CORRECTION_LEAD_RE =
  /^(?:actually|btw|by the way|fyi|note(?:\s+that)?|correction|update|for context)\s*[:,]?\s+(.+)$/iu;

const IMPLICIT_CONVENTION_RE =
  /^(?:always|never|from now on|going forward|in this (?:repo|repository|project|codebase)|we\s+(?:name|use|deploy|run|store|host|keep|manage|build|test|format|lint|commit|push|ship|sign|route|serve|require|enforce|switched|migrated|moved|replaced|rewrote|changed))\b/iu;

const IMPLICIT_DECLARATIVE_FACT_RE =
  /^(?:our|my|the|production|staging|dev|development|local|primary|main|default|legacy|internal|backend|frontend|mobile|ci|cd)\s+[\p{L}\p{N}_./-]{2,}(?:\s+[\p{L}\p{N}_./-]{1,}){0,7}\s+(?:is|are|uses?|runs?|lives?|connects?|requires?|listens?|deploys?|targets?|handles?|compiles?|persists?|syncs?|executes?|enforces?|escalates?|signs?|ships?|toggles?|settles?|sits?|starts?|expires?|renews?|rotates?|migrated|switched|moved)\b/iu;

const IMPLICIT_FOLLOWUP_CONVENTION_RE =
  /^also\s+(?:always\s+|never\s+)?(?:check|use|run|keep|avoid|ensure|verify|format|lint|test|include|prefer|remember)\b/iu;

function cleanImplicitClause(raw: string): string {
  return raw.replace(/^\s*(?:[-*•]\s+)?/u, "").replace(/\s+/gu, " ").trim();
}

/**
 * Extract durable implicit user preferences, project conventions, corrections, and architecture/environment
 * facts from a natural conversational turn without requiring `/remember` or an extra LLM round-trip.
 * Strictly ignores questions, coding tasks, error reports, pasted code blocks, and short filler.
 */
export function extractImplicitTurnFacts(message: string): readonly string[] {
  const whole = message.trim();
  if (whole.length < 14 || whole.length > 800) return [];
  if (whole.includes("```") || /^[>#|]/u.test(whole)) return [];

  const rawSentences = whole
    .split(/(?<=[.!?])\s+|\n+/u)
    .flatMap((part) =>
      part.split(/\s+[—–]\s+|\s+-\s+(?=(?:can|could|would|will|please|do|does|is|are|what|how|why|where|when)\b)/iu),
    );

  const extracted: string[] = [];
  const seen = new Set<string>();
  let priorWasConvention = false;

  for (const raw of rawSentences) {
    let clause = cleanImplicitClause(raw);
    if (clause.length < 14 || clause.length > 280) {
      priorWasConvention = false;
      continue;
    }
    if (clause.includes("?")) {
      priorWasConvention = false;
      continue;
    }
    const ordered = toldToRemember(clause);
    if (ordered !== undefined) {
      const key = ordered.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        extracted.push(ordered);
      }
      priorWasConvention = true;
      continue;
    }
    let fromCorrection = false;
    const corr = IMPLICIT_CORRECTION_LEAD_RE.exec(clause);
    if (corr !== null) {
      clause = cleanImplicitClause(corr[1] ?? "");
      fromCorrection = true;
      if (clause.length < 12) {
        priorWasConvention = false;
        continue;
      }
    }
    if (IMPLICIT_TASK_OR_QUESTION_START.test(clause) || IMPLICIT_BUG_OR_TRANSIENT.test(clause)) {
      priorWasConvention = false;
      continue;
    }
    const isConv: boolean = IMPLICIT_CONVENTION_RE.test(clause) || (priorWasConvention && IMPLICIT_FOLLOWUP_CONVENTION_RE.test(clause));
    const isPref = IMPLICIT_PREFERENCE_RE.test(clause);
    const isDecl = IMPLICIT_DECLARATIVE_FACT_RE.test(clause);
    if (isConv || isPref || isDecl || fromCorrection) {
      const normalized = clause.endsWith(".") || clause.endsWith("!") ? clause : `${clause}.`;
      const key = normalized.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        extracted.push(normalized);
      }
      priorWasConvention = isConv;
      if (extracted.length >= 3) break;
    } else {
      priorWasConvention = false;
    }
  }
  return extracted;
}
