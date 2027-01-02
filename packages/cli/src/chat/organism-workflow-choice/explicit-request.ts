import { regExpReplace, regExpReplacer } from "../../own-fields.js";
import { hasAny } from "./patterns.js";

/**
 * An explicit request is the user asking for Omega's orchestration machinery by name. In a script on the
 * default `/workflow auto` route it reaches the governed task tree, so it must stay narrow; where a person
 * types, the model decides (`modelDecides`). A mention counts when all of these hold:
 *
 * - an orchestration noun sits next to an orchestration verb or preposition ("use the task tree",
 *   "put this in background lanes", "split this across agents", "use the society");
 * - it is not negated in its clause ("don't use the task tree", "without using sub-agents");
 * - it is not a question about the capability ("how do I use the task tree?", "can you use subagents?");
 * - it does not name code ("run the task tree tests", "fix the bug in task-tree-drive/run.ts").
 *
 * Generic concurrency words ("4 workers", "background tasks", "parallel workers") and "the team" as a
 * business noun ("assign the ticket to the team") are ordinary coding vocabulary: workers never count
 * bare, and the weak forms that do count are refused in a concurrency or test-runner context.
 * Ambition words ("all features", "better than Codex", "chat OS") are NOT orchestration asks; they stay
 * as the `frontier_chat_os` complexity signal.
 *
 * - `task_tree`: the governed task tree, background lanes, sub-agents, parallel agents.
 * - `team`: an agent team or society ("use the team", "run it through the society"). Under an
 *   operator society/elastic route that is the in-process team's escape hatch, not a task tree.
 */
export type ExplicitOrganismRequestKind = "task_tree" | "team";

const GAP = String.raw`[^.!?;\n]{0,20}?`;
/** "the use of", "a run of", "each split": the verb spelled as a noun is not a request. */
const NOT_A_NOUN = String.raw`(?<!\b(?:the|a|an|its|their|our|his|her|my|your|no|any|each|every|this|that|of)\s+)`;
const VERB_WORD = String.raw`(?:use(?![- ]cases?\b)|using|run|execute|do|start|launch|spawn|delegate|dispatch|split|distribute|fan\s+out|parallel(?:ize|ise)|engage|create|spin\s+up|kick\s+off|drive)\b`;
/** The verb first: what stands in front of it is only looked at where one stands. */
const VERB = String.raw`\b(?=${VERB_WORD})${NOT_A_NOUN}${VERB_WORD}`;
/** Unambiguous names for Omega's orchestration machinery. */
const STRONG_NOUN = String.raw`(?:full\s+omega|omega\s+organism|full\s+organism|organism(?:\s+workflow)?|task[- ]?tree|run_task_tree|task\s+(?:distribution|distirbution)|sub[- ]?agents?|background\s+(?:lanes?|agents?)|parallel\s+(?:lanes?|agents?)|(?:three|3)[- ]?lanes?|(?:all\s+)?(?:three|3)\s+(?:based\s+)?(?:breakdown|breadkdown|lanes?))`;
/**
 * Generic programming words that only count right next to a verb and outside a concurrency context.
 * "run/start the background workers" manages processes, so worker nouns only follow "use"/"delegate to";
 * a bare "N workers" never counts, and a counted form needs "agents".
 */
const WEAK_WORKER_NOUN = String.raw`(?:background\s+(?:tasks?|workers?)|parallel\s+workers?)`;
const COUNTED_AGENTS = String.raw`(?:(?:multiple|several|many|two|three|four|five|six|\d+)\s+(?:parallel\s+|background\s+)?agents)`;
const WEAK_NOUN = String.raw`(?:${WEAK_WORKER_NOUN}|${COUNTED_AGENTS})`;
/** Singular "team" or a named team/society; a bare plural "teams" is usually the chat app. */
const TEAM_NOUN = String.raw`(?:(?:elastic|fixed|agent|parallel|multiple|several|\d+)\s+(?:teams?|societ(?:y|ies)|socity)|team|societ(?:y|ies)|socity)`;

/** Words that make the noun a name for code or a product surface: "the task tree tests", "team page". */
const CODE_WORD = String.raw`(?:tests?|specs?|suites?|code|modules?|files?|bugs?|views?|components?|ui|types?|schemas?|source|implementation|packages?|folders?|director(?:y|ies)|docs?|readme|regex(?:es)?|parser|classifier|receipts?|drive|driver|handler|runner|tool|command|logic|function|class|method|config(?:uration)?|script|fixtures?|mocks?|snapshots?|helpers?|utils?|nodes?|panel|screen|renderer|reducer|hooks?|router|controller|protocol|interface|api|endpoint|service|table|pool|thread|queue|server|process|pages?|members?|settings|webhook|channel|ids?|names?|admin|dashboard|profile|permissions?|roles?|notifications?|integration|app|bot|lead|status|layout|account|invites?|models?|entit(?:y|ies)|records?|objects?|structs?|enums?|columns?|fields?|query|resolvers?|mutations?)`;
/** Words that end a noun phrase, so a code word after them belongs to a different phrase. */
const PHRASE_BREAK = String.raw`(?:to|for|and|or|with|in|on|of|at|by|from|the|a|an|then|so|that|which|while|when|across|over|into|through|via|this|it|me|us|please|now|here|instead|as|if|but|until|before|after|is|are|be|fix|add|run|review|check|write|update|refactor|implement|build|make|find|look|audit|do|use)`;
const NOT_CODE = String.raw`(?![\w/-]{0,200}\.[a-z]{1,4}\b)(?!(?:['’]s)?(?:\s+(?!${PHRASE_BREAK}\b)[\w'-]+){0,3}?\s+${CODE_WORD}\b)`;

const TASK_TREE_BY_VERB = new RegExp(String.raw`${VERB}${GAP}\b${STRONG_NOUN}\b${NOT_CODE}`, "giu");
const TASK_TREE_BY_PREPOSITION = new RegExp(
  String.raw`\b(?:in|into|as|using|with|via|through)\s+(?:the\s+|a\s+|an\s+)?${STRONG_NOUN}\b${NOT_CODE}`,
  "giu",
);
const ACROSS_AGENTS = /\b(?:across|among|between)\s+(?:the\s+|multiple\s+|several\s+|many\s+|\d+\s+|two\s+|three\s+|four\s+|five\s+|parallel\s+|sub[- ]?)?agents?\b/giu;
const DELEGATE_TO = String.raw`delegate(?:\s+[\w-]+){0,3}?\s+to`;
const WEAK_BY_VERB = new RegExp(
  String.raw`\b(?=[udrslk]\w)` +
    NOT_A_NOUN +
    String.raw`\b(?:(?:use|using|${DELEGATE_TO})\s+(?:the\s+|some\s+)?${WEAK_WORKER_NOUN}` +
    String.raw`|(?:use|using|run|start|launch|spawn|spin\s+up|kick\s+off|${DELEGATE_TO})\s+(?:the\s+|some\s+)?${COUNTED_AGENTS})\b${NOT_CODE}`,
  "giu",
);
const WEAK_BY_PREPOSITION = new RegExp(
  String.raw`\b(?:in|into|via|through|using|with|as)\s+(?:the\s+)?${WEAK_NOUN}\b${NOT_CODE}`,
  "giu",
);
// Adjacent only: "use the team", "delegate this to the society", "run it through the elastic society".
// "assign the ticket to the team", "use the data from the team" and "run it by the team" do not count.
const TEAM_REQUEST = new RegExp(
  String.raw`(?:\b(?=[uesbdhr]\w)${NOT_A_NOUN}(?:use|using|engage|employ|spin\s+up|bring\s+in|delegate(?:\s+(?:it|this|that|these|them|the\s+[\w-]+))?\s+to|hand\s+(?:it|this|that)\s+(?:off\s+)?to|run\s+(?:it|this|that|these|them)\s+(?:through|via|past|with))|\b(?:through|via))` +
    String.raw`\s+(?:the\s+|a\s+|an\s+|your\s+|omega'?s\s+)?${TEAM_NOUN}\b(?!['’]s\b)${NOT_CODE}`,
  "giu",
);
// "with the team" is ordinary prose ("share this with the team"); only a NAMED society counts after it.
const WITH_NAMED_SOCIETY = /\bwith\s+(?:the\s+|an?\s+)?(?:elastic|fixed)\s+(?:societ(?:y|ies)|socity)\b/giu;
/** "in the background" names a lane only for a work verb; a shell job stays foreground. */
const BARE_BACKGROUND = /\b(?:in|into)\s+(?:the\s+)?background\b(?!\s+(?:colou?r|image|process(?:es)?|jobs?|threads?|tasks?\s+status))/giu;

// Work verbs that may send a job "in the background". Inspection verbs are allowed here because
// "inspect the repo in the background" asks for a background lane; "check background tasks" has no
// preposition and stays a read-only status turn.
/** The execution verb must govern the background phrase in the same sentence, in either word order. */
const BACKGROUND_WORK_VERB = String.raw`(?:use|run|execute|do|start|launch|spawn|delegate|route|drive|check|review|inspect|audit|analy[sz]e|explore|scan|research|investigate|work|handle)`, BACKGROUND_WORK_VERB_ONLY = new RegExp(String.raw`\b${BACKGROUND_WORK_VERB}\b`, "iu");
const BACKGROUND_EXECUTION_BEFORE = new RegExp(String.raw`\b${BACKGROUND_WORK_VERB}\b[^.!?;\n]{0,240}\b(?:in|into)\s+(?:the\s+)?background$`, "iu");
const BACKGROUND_EXECUTION_AFTER = new RegExp(String.raw`^(?:in|into)\s+(?:the\s+)?background\b[^.!?;\n]{0,240}\b${BACKGROUND_WORK_VERB}\b`, "iu");
/** Visual or auditory descriptions use "background" as the subject matter, not a work lane. */
const BACKGROUND_VISUAL_DESCRIPTION = /\b(?:identify|describe|inspect|explain)\b[^.!?;\n]{0,64}\b(?:person|people|landmark|building|logo|scene|sky|tree|wall)\b[^.!?;\n]{0,32}\b(?:in|into)\s+(?:the\s+)?background$/iu;
const BACKGROUND_AUDIO_DESCRIPTION = /\b(?:identify|describe|research|explain)\b[^.!?;\n]{0,64}\b(?:song|music|noise|sound|audio)\b[^.!?;\n]{0,32}\b(?:play(?:s|ed|ing)?|heard|in|into)\b[^.!?;\n]{0,24}\b(?:in|into)\s+(?:the\s+)?background$/iu;
/** "run the dev server in the background" is a shell job for the foreground agent, not a lane. */
const SHELL_BACKGROUND_JOB = /\b(?:run|start|launch|spawn|keep|leave)\b[^.!?;\n]{0,60}\b(?:servers?|watch(?:er)?|daemon|process(?:es)?|commands?|scripts?|npm|pnpm|yarn|bun|docker|compose|tail|builds?|tests?|test\s+suite|jobs?)\b[^.!?;\n]{0,40}\bin\s+(?:the\s+)?background$/iu, BACKGROUND_LOOK_WINDOW = 280;
/** A preposition form ("in the task tree") needs a work verb; "show me what's in the task tree" is not a request. */
const WORK_VERB = /\b(?:put|run|do|execute|handle|process|work|review|inspect|audit|analy[sz]e|explore|scan|research|investigate|fix|build|implement|refactor|rewrite|write|test|split|distribute|send|move|launch|start|spawn|route|drive|dispatch|delegate|finish|complete|tackle|continue|redo|parallel(?:ize|ise)|plan|break|migrate|port|update|upgrade|improve|optimi[sz]e|clean|debug|evaluate|compare|study|summari[sz]e|draft|push|queue|schedule|solve|take|farm|offload|hand|use|using)\b/iu;
/** Distributing requests, tickets or traffic across agents is a product feature, not orchestration. */
const ACROSS_AGENTS_DOMAIN = /\b(?:requests?|traffic|load|messages?|calls?|tickets?|users?|connections?|events?|queries|leads?|customers?|chats?|conversations?|round[- ]robin)\b/iu;
/** Concurrency and test-runner vocabulary: a weak noun here is a worker pool or a test flag. */
const CONCURRENCY_CONTEXT = /\b(?:asyncio|async|celery|sidekiq|resque|rq|bull(?:mq)?|goroutines?|threads?|thread\s*pool|executor|workers?|jobs?|process(?:es)?|cluster|fastapi|django|flask|rails|express|queues?|cron|scheduler|pool|servers?|simulation|jest|pytest|vitest|mocha|test\s+suite|tests?|builds?|webpack|ci|docker|kubernetes|k8s|tickets?|customers?|round[- ]robin|syncs?)\b/iu;

const CODE_PATH_TOKEN = /(?:\/|\.(?:tsx?|jsx?|mjs|cjs|py|go|rs|java|kt|rb|json|md|ya?ml|toml|sh|css|html?)$)/iu;
/** "tests for the task tree", "the bug in the society": the machinery is the subject of code work. */
const CODE_SUBJECT = new RegExp(
  String.raw`\b(?:tests?|specs?|suites?|bugs?|fix(?:es)?|issues?|regressions?|errors?|crash(?:es)?|failures?|typos?|coverage|lint)\s+(?:for|in|of|on|inside|around|with|from|under)\s+(?:the\s+|our\s+|omega'?s\s+)?(?:${STRONG_NOUN}|${WEAK_NOUN}|${TEAM_NOUN})\b`,
  "giu",
);

/**
 * "make the planner use sub-agents", "the router should use the task tree": a component of the code is
 * the subject, so the sentence asks for a code change, not for orchestration of this turn.
 */
const CODE_COMPONENT_USES = new RegExp(
  String.raw`\b(?:(?:make|let|have|get|teach|allow|configure|change|update|force)\s+(?:the|our|omega'?s|its|each|every)\s+(?:[\w-]+\s+){1,3}?(?:to\s+)?` +
    String.raw`|(?:the|our|omega'?s|its|each|every)\s+(?:[\w-]+\s+){1,3}?(?:should|must|needs?\s+to|will|would|can|could|shall)\s+(?:always\s+|also\s+|only\s+|now\s+)?)` +
    String.raw`(?:use|run|spawn|call|start|launch)\b`,
  "giu",
);

const withoutEndSigns = regExpReplacer(/(?<![.,;:!?)"'`\]])[.,;:!?)"'`\]]+$/gu, "");

/** Replace code references (paths, "tests for the task tree") so they cannot read as requests. */
function maskCodeReferences(text: string): string {
  const pathsMasked = regExpReplace(text, /\S+/gu, (token) => {
    const core = withoutEndSigns(token);
    return core.length > 0 && CODE_PATH_TOKEN.test(core) ? `codepath${token.slice(core.length)}` : token;
  });
  return pathsMasked.replace(CODE_SUBJECT, "coderef").replace(CODE_COMPONENT_USES, "coderef");
}

const CLAUSE_BREAK = /[.,;:!?\n—–()]/u;
const SENTENCE_BREAK = /[.!?\n]/u;

/** What was found out about the text that is read now. Many matches can stand in one long sentence. */
interface Read {
  readonly text: string;
  readonly breaks: Map<RegExp, readonly number[]>;
  readonly has: Map<string, boolean>;
  readonly ends: Map<string, Ends>;
}
/** The first and the last match in a piece of a text, each from its beginning to its end. */
type Ends = readonly [first: readonly [number, number], last: readonly [number, number]] | undefined;
let read: Read | undefined;
function readOf(text: string): Read {
  if (read?.text !== text) read = { text, breaks: new Map(), has: new Map(), ends: new Map() };
  return read;
}

/** How many places in `text` where it breaks stand in front of `index`, and all of them. */
function breaksBefore(text: string, index: number, pattern: RegExp): readonly [number, readonly number[]] {
  const { breaks } = readOf(text);
  const places = breaks.get(pattern) ?? Array.from(text.matchAll(new RegExp(pattern, "gu")), (one) => one.index);
  breaks.set(pattern, places);
  let [low, high] = [0, places.length];
  while (low < high) {
    const middle = (low + high) >> 1;
    if (places[middle]! < index) low = middle + 1;
    else high = middle;
  }
  return [low, places];
}

function lastBreakBefore(text: string, index: number, pattern: RegExp): number {
  const [count, places] = breaksBefore(text, index, pattern);
  return count === 0 ? 0 : places[count - 1]! + 1;
}

function firstBreakAt(text: string, index: number, pattern: RegExp): number {
  const [count, places] = breaksBefore(text, index, pattern);
  return count === places.length ? text.length : places[count]! + 1;
}

/** Whether `pattern` stands in `text` between these two places, asked once. */
function hasBetween(text: string, from: number, to: number, pattern: RegExp): boolean {
  const { has } = readOf(text);
  const key = `${from} ${to} ${pattern.source}`;
  const known = has.get(key) ?? hasAny(text.slice(from, to), pattern);
  has.set(key, known);
  return known;
}

const NEGATION = /\b(?:don'?t|dont|do\s+not|does\s+not|doesn'?t|never|without|no|not|instead\s+of|rather\s+than|avoid(?:ing)?|skip(?:ping)?|stop\s+using|no\s+need\s+to)\b/iu;
const NOT_A_NEGATION = /\b(?:don'?t\s+(?:forget|hesitate)|not\s+only|no\s+matter|whether\s+or\s+not|if\s+not)\b/giu;
/** A conjunction starts a new instruction: "don't touch the tests and use sub-agents" is not negated. */
const CLAUSE_CONJUNCTION = /\b(?:and|but|then|so|just|also)\b/giu;

function negated(text: string, start: number, matched: string): boolean {
  const clauseStart = Math.max(lastBreakBefore(text, start, CLAUSE_BREAK), start - 48);
  let window = text.slice(clauseStart, start);
  const conjunctions = [...window.matchAll(CLAUSE_CONJUNCTION)];
  const lastConjunction = conjunctions.at(-1);
  if (lastConjunction?.index !== undefined) window = window.slice(lastConjunction.index + lastConjunction[0].length);
  return NEGATION.test(window.replace(NOT_A_NEGATION, " ")) || NEGATION.test(matched.replace(NOT_A_NEGATION, " "));
}

const SENTENCE_LEAD = String.raw`^(?:(?:so|and|but|ok(?:ay)?|hey|also|then|wait)[,\s]+)?`;
/** Inverted auxiliaries and "explain/describe" ask about the capability; they never request it. */
const AUXILIARY_QUESTION = new RegExp(
  SENTENCE_LEAD + String.raw`(?:does|did|is|are|was|were|should|shall|isn'?t|aren'?t|doesn'?t|didn'?t|am\s+i|do\s+(?:you|we|i|they)|explain|describe|tell\s+me\s+(?:about|how|what|why|whether))\b`,
  "iu",
);
/** A wh-word opens a question when a question mark ends it or an auxiliary follows ("how do I ..."). */
const WH_WORD = new RegExp(SENTENCE_LEAD + String.raw`(?:how(?!\s+about\b)|what|why|where|when|which|who)\b`, "iu");
const WH_AUXILIARY = new RegExp(
  SENTENCE_LEAD + String.raw`(?:how|what|why|where|when|which|who)(?:['’]s|\s+(?:do|does|did|is|are|was|were|can|could|would|should|will|to|happens?|happened))\b`,
  "iu",
);
/**
 * "can you use subagents?" asks whether the capability exists: the machinery is the verb's whole object
 * and nothing follows but a scope that names no job ("for this kind of work", "for tasks like this",
 * "for things like this", "in general"). "could you split this across agents?", "could you use
 * subagents for this?" and "can you do the refactor in the background?" carry a job, so they are
 * polite requests.
 */
const POLITE_CAPABILITY_QUESTION = new RegExp(
  SENTENCE_LEAD +
    String.raw`(?:can|could|would|will)\s+(?:you|we|i|omega)\s+(?:also\s+|even\s+|actually\s+)?(?:use|run|spawn|launch|start|create|do|try|access)\s+` +
    String.raw`(?:the\s+|a\s+|an\s+|some\s+)?(?:${STRONG_NOUN}|${WEAK_NOUN}|${TEAM_NOUN})` +
    String.raw`(?:\s+(?:here|now|too|also|as\s+well|at\s+all|in\s+omega|in\s+this\s+(?:repo|workspace|session|project)|please|yet|instead|in\s+general|` +
    String.raw`for\s+(?:this|that|these|those)\s+kinds?\s+of\s+(?:work|tasks?|things?|jobs?|problems?)|for\s+(?:tasks?|things?|work|jobs?|problems?)\s+like\s+(?:this|that|these|those)))?\s*\?$`,
  "iu",
);

function sentenceAround(text: string, start: number, end: number): string {
  return text.slice(lastBreakBefore(text, start, SENTENCE_BREAK), firstBreakAt(text, end, SENTENCE_BREAK));
}

/** The first and the last match of `pattern` in `text` between these two places, looked for once. */
function endsBetween(text: string, from: number, to: number, pattern: RegExp): Ends {
  const { ends } = readOf(text);
  const key = `${from} ${to} ${pattern.source}`;
  if (ends.has(key)) return ends.get(key);
  const found = Array.from(text.slice(from, to).matchAll(new RegExp(pattern, "giu")), (one) => {
    const at = from + one.index;
    return [at, at + one[0].length] as const;
  });
  const known: Ends = found.length === 0 ? undefined : [found[0]!, found.at(-1)!];
  ends.set(key, known);
  return known;
}

/** Whether `pattern` stands in the clause around a match, beside the match itself ("background workers" is not its own context). */
function hasInClause(text: string, start: number, end: number, pattern: RegExp): boolean {
  const from = lastBreakBefore(text, start, CLAUSE_BREAK);
  const ends = endsBetween(text, from, firstBreakAt(text, end, CLAUSE_BREAK), pattern);
  if (ends === undefined) return false;
  const [first, last] = ends;
  if (first[1] <= start || last[0] >= end) return true;
  // They reach into the match itself: then only the part beside it counts.
  return (
    (first[0] < start && hasAny(text.slice(first[0], start), pattern)) ||
    (last[1] > end && hasAny(text.slice(end, last[1]), pattern))
  );
}

/** "how do I use the task tree?", "is it possible to run background lanes here?", "can you use subagents?" */
function capabilityQuestion(text: string, start: number, end: number): boolean {
  const from = lastBreakBefore(text, start, SENTENCE_BREAK);
  const to = firstBreakAt(text, end, SENTENCE_BREAK);
  const { has } = readOf(text);
  const key = `cap ${from} ${to}`;
  const cached = has.get(key);
  if (cached !== undefined) return cached;
  const sentence = text.slice(from, to).trim();
  const result =
    AUXILIARY_QUESTION.test(sentence) ||
    (WH_WORD.test(sentence) && (sentence.endsWith("?") || WH_AUXILIARY.test(sentence))) ||
    POLITE_CAPABILITY_QUESTION.test(sentence);
  has.set(key, result);
  return result;
}

interface RequestArm {
  readonly pattern: RegExp;
  /** Extra condition on the matched span beyond negation and capability questions. */
  readonly accepts?: (text: string, start: number, end: number) => boolean;
}

const needsWorkVerb = (text: string, start: number, end: number): boolean =>
  hasBetween(text, lastBreakBefore(text, start, SENTENCE_BREAK), firstBreakAt(text, end, SENTENCE_BREAK), WORK_VERB);
const outsideConcurrencyContext = (text: string, start: number, end: number): boolean =>
  !hasInClause(text, start, end, CONCURRENCY_CONTEXT);

const TASK_TREE_ARMS: readonly RequestArm[] = [
  { pattern: TASK_TREE_BY_VERB },
  { pattern: TASK_TREE_BY_PREPOSITION, accepts: needsWorkVerb },
  {
    pattern: ACROSS_AGENTS,
    accepts: (text, start, end) => !hasInClause(text, start, end, ACROSS_AGENTS_DOMAIN),
  },
  { pattern: WEAK_BY_VERB, accepts: outsideConcurrencyContext },
  {
    pattern: WEAK_BY_PREPOSITION,
    accepts: (text, start, end) => outsideConcurrencyContext(text, start, end) && needsWorkVerb(text, start, end),
  },
  {
    pattern: BARE_BACKGROUND,
    accepts: (text, start, end) => {
      const sFrom = lastBreakBefore(text, start, SENTENCE_BREAK);
      const sTo = firstBreakAt(text, end, SENTENCE_BREAK);
      if (!hasBetween(text, sFrom, sTo, BACKGROUND_WORK_VERB_ONLY)) return false;
      const before = text.slice(Math.max(sFrom, start - BACKGROUND_LOOK_WINDOW), end);
      const after = text.slice(start, Math.min(sTo, end + BACKGROUND_LOOK_WINDOW));
      const governed = BACKGROUND_EXECUTION_BEFORE.test(before) || BACKGROUND_EXECUTION_AFTER.test(after);
      return governed && !BACKGROUND_VISUAL_DESCRIPTION.test(before) && !BACKGROUND_AUDIO_DESCRIPTION.test(before) && !SHELL_BACKGROUND_JOB.test(before);
    },
  },
];

const TEAM_ARMS: readonly RequestArm[] = [{ pattern: TEAM_REQUEST }, { pattern: WITH_NAMED_SOCIETY }];

function anyArmRequests(text: string, arms: readonly RequestArm[]): boolean {
  for (const arm of arms) {
    for (const match of text.matchAll(arm.pattern)) {
      const start = match.index;
      const end = start + match[0].length;
      if (negated(text, start, match[0]) || capabilityQuestion(text, start, end)) continue;
      if (arm.accepts !== undefined && !arm.accepts(text, start, end)) continue;
      return true;
    }
  }
  return false;
}

/**
 * One of these stands in every name of the machinery above: a message without any asks for none of it. The patterns are
 * dear, 15 to 30 ms for a short message, and no key is read meanwhile. A new name without such a word adds one here.
 */
const A_WORD_OF_THE_NAMES =
  /omega|organism|tree|distribution|distirbution|agent|background|lane|breakdown|breadkdown|worker|team|societ|socity/iu;

export function explicitOrganismRequestKind(text: string): ExplicitOrganismRequestKind | undefined {
  if (!hasAny(text, A_WORD_OF_THE_NAMES)) return undefined;
  const masked = maskCodeReferences(text);
  try {
    if (anyArmRequests(masked, TASK_TREE_ARMS)) return "task_tree";
    if (anyArmRequests(masked, TEAM_ARMS)) return "team";
    return undefined;
  } finally {
    read = undefined; // no message stays here
  }
}

/**
 * The ambition phrasing that used to count as explicit ("perfect the chat OS with all features",
 * "better than Codex"). It is not an orchestration ask, so it only routes when signal auto-routing
 * is opted in, which restores the older classifier contract faithfully.
 */
export function isFrontierAmbitionRequest(text: string): boolean {
  return hasAny(text, /\b(?:use|run|execute|do|make|build|wire|integrate|intergt(?:e|ed|ing)?|perfect|prefect|route|drive)\b/iu) &&
    hasAny(text, /\b(?:chat[- ]?os|full capabilit(?:y|ies)|all omega capabilit(?:y|ies)|all features?|5[- ]?years? ahead|five[- ]?years? ahead|(?:better|beter|tter) than (?:any\s+)?(?:codex|hermes|claude|claw(?:[- ]?bot)?))\b/iu);
}

export function isExplicitOrganismWorkflowRequest(text: string): boolean {
  return explicitOrganismRequestKind(text) !== undefined;
}
