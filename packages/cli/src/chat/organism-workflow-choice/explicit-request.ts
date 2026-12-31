import { hasAny } from "./patterns.js";

/**
 * An explicit request is the user asking for Omega's orchestration machinery by name. In the default
 * `/workflow auto` route it is the ONLY way a chat turn reaches the governed task tree, so it must stay
 * narrow. A mention counts when all of these hold:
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
const VERB = NOT_A_NOUN +
  String.raw`\b(?:use(?![- ]cases?\b)|using|run|execute|do|start|launch|spawn|delegate|dispatch|split|distribute|fan\s+out|parallel(?:ize|ise)|engage|create|spin\s+up|kick\s+off|drive)\b`;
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
const NOT_CODE = String.raw`(?![\w/-]*\.[a-z]{1,4}\b)(?!(?:['’]s)?(?:\s+(?!${PHRASE_BREAK}\b)[\w'-]+){0,3}?\s+${CODE_WORD}\b)`;

const TASK_TREE_BY_VERB = new RegExp(String.raw`${VERB}${GAP}\b${STRONG_NOUN}\b${NOT_CODE}`, "giu");
const TASK_TREE_BY_PREPOSITION = new RegExp(
  String.raw`\b(?:in|into|as|using|with|via|through)\s+(?:the\s+|a\s+|an\s+)?${STRONG_NOUN}\b${NOT_CODE}`,
  "giu",
);
const ACROSS_AGENTS = /\b(?:across|among|between)\s+(?:the\s+|multiple\s+|several\s+|many\s+|\d+\s+|two\s+|three\s+|four\s+|five\s+|parallel\s+|sub[- ]?)?agents?\b/giu;
const DELEGATE_TO = String.raw`delegate(?:\s+[\w-]+){0,3}?\s+to`;
const WEAK_BY_VERB = new RegExp(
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
  String.raw`(?:${NOT_A_NOUN}\b(?:use|using|engage|employ|spin\s+up|bring\s+in|delegate(?:\s+(?:it|this|that|these|them|the\s+[\w-]+))?\s+to|hand\s+(?:it|this|that)\s+(?:off\s+)?to|run\s+(?:it|this|that|these|them)\s+(?:through|via|past|with))|\b(?:through|via))` +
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
const BACKGROUND_WORK_VERB = String.raw`(?:use|run|execute|do|start|launch|spawn|delegate|route|drive|check|review|inspect|audit|analy[sz]e|explore|scan|research|investigate|work|handle)`;
const BACKGROUND_EXECUTION_BEFORE = new RegExp(String.raw`\b${BACKGROUND_WORK_VERB}\b[^.!?;\n]{0,240}\b(?:in|into)\s+(?:the\s+)?background\b`, "iu");
const BACKGROUND_EXECUTION_AFTER = new RegExp(String.raw`\b(?:in|into)\s+(?:the\s+)?background\b[^.!?;\n]{0,240}\b${BACKGROUND_WORK_VERB}\b`, "iu");
/** Visual or auditory descriptions use "background" as the subject matter, not a work lane. */
const BACKGROUND_VISUAL_DESCRIPTION = /\b(?:identify|describe|inspect|explain)\b[^.!?;\n]{0,64}\b(?:person|people|landmark|building|logo|scene|sky|tree|wall)\b[^.!?;\n]{0,32}\b(?:in|into)\s+(?:the\s+)?background\b/iu;
const BACKGROUND_AUDIO_DESCRIPTION = /\b(?:identify|describe|research|explain)\b[^.!?;\n]{0,64}\b(?:song|music|noise|sound|audio)\b[^.!?;\n]{0,32}\b(?:play(?:s|ed|ing)?|heard|in|into)\b[^.!?;\n]{0,24}\b(?:in|into)\s+(?:the\s+)?background\b/iu;
/** "run the dev server in the background" is a shell job for the foreground agent, not a lane. */
const SHELL_BACKGROUND_JOB = /\b(?:run|start|launch|spawn|keep|leave)\b[^.!?;\n]{0,60}\b(?:servers?|watch(?:er)?|daemon|process(?:es)?|commands?|scripts?|npm|pnpm|yarn|bun|docker|compose|tail|builds?|tests?|test\s+suite|jobs?)\b[^.!?;\n]{0,40}\bin\s+(?:the\s+)?background\b/iu;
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

/** Replace code references (paths, "tests for the task tree") so they cannot read as requests. */
function maskCodeReferences(text: string): string {
  const pathsMasked = text.replace(/\S+/gu, (token) => {
    const core = token.replace(/[.,;:!?)"'`\]]+$/u, "");
    return core.length > 0 && CODE_PATH_TOKEN.test(core) ? `codepath${token.slice(core.length)}` : token;
  });
  return pathsMasked.replace(CODE_SUBJECT, "coderef").replace(CODE_COMPONENT_USES, "coderef");
}

const CLAUSE_BREAK = /[.,;:!?\n—–()]/u;
const SENTENCE_BREAK = /[.!?\n]/u;

function lastBreakBefore(text: string, index: number, pattern: RegExp): number {
  for (let i = index - 1; i >= 0; i -= 1) if (pattern.test(text[i]!)) return i + 1;
  return 0;
}

function firstBreakAt(text: string, index: number, pattern: RegExp): number {
  for (let i = index; i < text.length; i += 1) if (pattern.test(text[i]!)) return i + 1;
  return text.length;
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

/** The clause around a match, without the match itself (so "background workers" is not its own context). */
function clauseContext(text: string, start: number, end: number): string {
  return `${text.slice(lastBreakBefore(text, start, CLAUSE_BREAK), start)} ${text.slice(end, firstBreakAt(text, end, CLAUSE_BREAK))}`;
}

/** "how do I use the task tree?", "is it possible to run background lanes here?", "can you use subagents?" */
function capabilityQuestion(text: string, start: number, end: number): boolean {
  const sentence = sentenceAround(text, start, end).trim();
  if (AUXILIARY_QUESTION.test(sentence)) return true;
  if (WH_WORD.test(sentence) && (sentence.endsWith("?") || WH_AUXILIARY.test(sentence))) return true;
  return POLITE_CAPABILITY_QUESTION.test(sentence);
}

interface RequestArm {
  readonly pattern: RegExp;
  /** Extra condition on the matched span beyond negation and capability questions. */
  readonly accepts?: (text: string, start: number, end: number) => boolean;
}

const needsWorkVerb = (text: string, start: number, end: number): boolean =>
  hasAny(sentenceAround(text, start, end), WORK_VERB);
const outsideConcurrencyContext = (text: string, start: number, end: number): boolean =>
  !hasAny(clauseContext(text, start, end), CONCURRENCY_CONTEXT);

const TASK_TREE_ARMS: readonly RequestArm[] = [
  { pattern: TASK_TREE_BY_VERB },
  { pattern: TASK_TREE_BY_PREPOSITION, accepts: needsWorkVerb },
  {
    pattern: ACROSS_AGENTS,
    accepts: (text, start, end) => !hasAny(clauseContext(text, start, end), ACROSS_AGENTS_DOMAIN),
  },
  { pattern: WEAK_BY_VERB, accepts: outsideConcurrencyContext },
  {
    pattern: WEAK_BY_PREPOSITION,
    accepts: (text, start, end) => outsideConcurrencyContext(text, start, end) && needsWorkVerb(text, start, end),
  },
  {
    pattern: BARE_BACKGROUND,
    accepts: (text, start, end) => {
      const sentence = sentenceAround(text, start, end);
      const governed = BACKGROUND_EXECUTION_BEFORE.test(sentence) || BACKGROUND_EXECUTION_AFTER.test(sentence);
      return governed && !BACKGROUND_VISUAL_DESCRIPTION.test(sentence) && !BACKGROUND_AUDIO_DESCRIPTION.test(sentence) && !SHELL_BACKGROUND_JOB.test(sentence);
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

export function explicitOrganismRequestKind(text: string): ExplicitOrganismRequestKind | undefined {
  const masked = maskCodeReferences(text);
  if (anyArmRequests(masked, TASK_TREE_ARMS)) return "task_tree";
  if (anyArmRequests(masked, TEAM_ARMS)) return "team";
  return undefined;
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
