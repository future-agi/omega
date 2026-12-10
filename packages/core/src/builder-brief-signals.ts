/**
 * @module builder-brief-signals
 *
 * How the brief compiler (`createAgentBuilderPlanFromBrief`) reads a brief: which signals it carries
 * and which template category it picks. No model is called.
 *
 * ## Why this module exists
 *
 * The compiler used to test `brief.toLowerCase().includes(keyword)` and take the first category in a
 * fixed order. Any word that merely contained a keyword picked the agent: "locally" and "recall" hold
 * "call" (the realtime voice operator), "report" holds "repo" and "latest" holds "test" (the software
 * engineer), "resource" holds "source" (the research analyst), "olives" holds "live". And a caller's
 * `defaultCategory` (the CLI's `--category`) was never reached for a brief with no keyword, because
 * the "governed" fallback signal mapped to `enterprise` first.
 *
 * ## The rules
 *
 * - A brief is split into words (runs of letters and digits, lower-cased). A keyword matches a whole
 *   word, or that word's plural (`papers`, `pdfs`, `policies`); a keyword that is a verb also matches its
 *   `-ed` and `-ing` forms (`cited`, `testing`, `debugging`, `scheduling`). A two-word keyword
 *   (`pull request`, `due diligence`) matches two consecutive words.
 * - Each keyword occurrence counts once; an occurrence in the brief's subject (its words before the
 *   first `that`, `which`, `who`, `with`, `using` or `to`, or the first punctuation mark) counts
 *   {@link SUBJECT_WEIGHT} times, since "an RFP response agent that reads PDFs" is an RFP agent.
 * - A category's score is the sum of its signals' counts. The highest score wins; a tie goes to the
 *   category earlier in {@link CATEGORY_ORDER}.
 * - No category signal at all: a governed keyword (`approval`, `audit`, ...) picks `enterprise`;
 *   otherwise the caller's `defaultCategory` does, and `enterprise` when there is none.
 * - An explicit `category` skips all of this.
 */

/** The template category a brief compiles to. Mirrors `AgentBuilderTemplate["category"]`. */
export type BriefCategory = "personal" | "enterprise" | "realtime" | "engineering" | "research";

/** A signal a brief can carry. Several shape the plan's tools, skills and guardrails. */
export type BriefSignal =
  | "support"
  | "research"
  | "terminal"
  | "realtime"
  | "personal"
  | "document"
  | "data"
  | "multimodal"
  | "governed";

/** The keywords of each signal, in the order signals are listed in a plan. */
export const BRIEF_SIGNAL_KEYWORDS: Readonly<Record<BriefSignal, readonly string[]>> = Object.freeze({
  support: ["support", "ticket", "customer", "refund", "billing", "incident", "account"],
  research: ["research", "cite", "citation", "source", "paper", "pdf", "market", "due diligence", "evidence"],
  terminal: ["terminal", "repo", "code", "debug", "test", "benchmark", "shell", "github", "pull request"],
  realtime: ["voice", "audio", "call", "phone", "realtime", "live", "conversation"],
  personal: ["personal", "calendar", "email", "inbox", "reminder", "schedule"],
  document: ["rfp", "proposal", "contract", "document", "invoice", "spreadsheet", "deck", "legal"],
  data: ["data", "chart", "csv", "excel", "analysis", "analytics", "metric", "pricing", "table"],
  multimodal: ["image", "screenshot", "vision", "video", "file", "attachment"],
  governed: ["approval", "approve", "risk", "compliance", "regulated", "security", "privacy", "audit"]
});

/** Keywords that are verbs, so `-ed` and `-ing` forms match them too. Nouns match only their plurals. */
const VERB_KEYWORDS: ReadonlySet<string> = new Set([
  "support", "refund", "research", "cite", "code", "debug", "test", "benchmark", "call", "schedule",
  "email", "approve", "audit", "chart", "invoice"
]);

/** The signals each category is scored on. `data`, `multimodal` and `governed` pick no category. */
const CATEGORY_SIGNALS: Readonly<Record<BriefCategory, readonly BriefSignal[]>> = Object.freeze({
  engineering: ["terminal"],
  realtime: ["realtime"],
  personal: ["personal"],
  research: ["research"],
  enterprise: ["support", "document"]
});

/** Tie order: the order the compiler used to test categories in. */
export const CATEGORY_ORDER: readonly BriefCategory[] = Object.freeze(["engineering", "realtime", "personal", "research", "enterprise"]);

/** How many times a keyword in the brief's subject counts. */
export const SUBJECT_WEIGHT = 3;

const SIGNAL_ORDER = Object.keys(BRIEF_SIGNAL_KEYWORDS) as BriefSignal[];
const SUBJECT_END_WORDS: ReadonlySet<string> = new Set(["that", "which", "who", "with", "using", "to"]);

/** What a brief says, as {@link readBrief} finds it. */
export interface BriefReading {
  /** Signals with at least one keyword, in {@link BRIEF_SIGNAL_KEYWORDS} order. */
  readonly matched: readonly BriefSignal[];
  /** Weighted keyword count of each matched signal. */
  readonly scores: Readonly<Partial<Record<BriefSignal, number>>>;
}

/** Reads the signals of a brief by whole words, as the module comment describes. */
export function readBrief(brief: string): BriefReading {
  const segments = briefSegments(brief);
  const scores: Partial<Record<BriefSignal, number>> = {};
  for (const signal of SIGNAL_ORDER) {
    let score = 0;
    for (const keyword of BRIEF_SIGNAL_KEYWORDS[signal]) {
      const parts = keyword.split(" ");
      score += countPhrase(segments.subject, parts) * SUBJECT_WEIGHT + countPhrase(segments.rest, parts);
    }
    if (score > 0) {
      scores[signal] = score;
    }
  }
  return { matched: SIGNAL_ORDER.filter((signal) => scores[signal] !== undefined), scores };
}

/**
 * The signals a plan records: the matched ones, or `["governed"]` when the brief matched none (the
 * compiler then scaffolds a governed agent).
 */
export function briefSignals(reading: BriefReading): BriefSignal[] {
  return reading.matched.length > 0 ? [...reading.matched] : ["governed"];
}

/**
 * The category a brief compiles to. `options.category` wins outright; otherwise the scores decide, and
 * `options.defaultCategory` (else `enterprise`) applies when no category signal and no governed keyword
 * matched.
 */
export function briefCategory(
  reading: BriefReading,
  options: { readonly category?: BriefCategory; readonly defaultCategory?: BriefCategory } = {}
): BriefCategory {
  if (options.category !== undefined) {
    return options.category;
  }
  let best: BriefCategory | undefined;
  let bestScore = 0;
  for (const category of CATEGORY_ORDER) {
    const score = CATEGORY_SIGNALS[category].reduce((total, signal) => total + (reading.scores[signal] ?? 0), 0);
    if (score > bestScore) {
      best = category;
      bestScore = score;
    }
  }
  if (best !== undefined) {
    return best;
  }
  if (reading.scores.governed !== undefined) {
    return "enterprise";
  }
  return options.defaultCategory ?? "enterprise";
}

/** The brief's words, lower-cased, split into its subject and the rest. */
function briefSegments(brief: string): { readonly subject: readonly string[]; readonly rest: readonly string[] } {
  const firstClause = brief.split(/[.!?,:;]/u)[0] ?? "";
  const clauseWords = words(firstClause);
  let subjectLength = clauseWords.findIndex((word) => SUBJECT_END_WORDS.has(word));
  if (subjectLength < 0) subjectLength = clauseWords.length;
  const all = words(brief);
  return { subject: all.slice(0, subjectLength), rest: all.slice(subjectLength) };
}

function words(text: string): string[] {
  return text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 0);
}

function countPhrase(tokens: readonly string[], parts: readonly string[]): number {
  let count = 0;
  for (let index = 0; index + parts.length <= tokens.length; index += 1) {
    let matched = true;
    for (let offset = 0; offset < parts.length; offset += 1) {
      const keyword = parts[offset]!;
      const token = tokens[index + offset]!;
      const last = offset === parts.length - 1;
      if (!(last ? wordMatches(token, keyword) : token === keyword)) {
        matched = false;
        break;
      }
    }
    if (matched) count += 1;
  }
  return count;
}

/** True when `token` is `keyword`, its plural, or (for a verb keyword) its `-ed` or `-ing` form. */
export function wordMatches(token: string, keyword: string): boolean {
  if (token === keyword) return true;
  if (pluralForms(keyword).includes(token)) return true;
  return VERB_KEYWORDS.has(keyword) && verbForms(keyword).includes(token);
}

function pluralForms(keyword: string): string[] {
  const forms = [`${keyword}s`, `${keyword}es`];
  if (keyword.endsWith("y") && !/[aeiou]y$/u.test(keyword)) forms.push(`${keyword.slice(0, -1)}ies`);
  return forms;
}

function verbForms(keyword: string): string[] {
  const stem = keyword.endsWith("e") ? keyword.slice(0, -1) : keyword;
  const forms = [`${stem}ed`, `${stem}ing`];
  // debug -> debugged, debugging: a short vowel before one final consonant doubles it.
  if (/[^aeiou][aeiou][bdgmnpt]$/u.test(keyword)) {
    const last = keyword.slice(-1);
    forms.push(`${keyword}${last}ed`, `${keyword}${last}ing`);
  }
  return forms;
}
