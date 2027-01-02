/**
 * What the chat searches its facts with: the message, or, for one that names nothing a memory could have ("Go on.", "Yes,
 * please."), that message together with the last one of the person that says more. The rules are those a run of `@omega/core`
 * searches its memory with (packages/core/src/turn-recall-query.ts, no public export); turn-recall-query.test.ts holds the two
 * together.
 */
import type { MemorySearchResult, Message } from "@omega/core";
import { playbooksIn } from "./said-in.js";
import { isRuntimeGeneratedUserMessage, syntheticTurnTag } from "./transcript-turns.js";

const FEW_WORDS = 3;
const FEW_LETTERS = 20;

const wordsIn = (text: string): readonly string[] =>
  text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];

function saysLittle(text: string): boolean {
  const words = wordsIn(text);
  return words.length <= FEW_WORDS && [...words.join("")].length < FEW_LETTERS;
}

const wordsOf = ({ content }: Message): string =>
  (typeof content === "string"
    ? content
    : content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
  ).trim();

/** A turn with the person's own words: no note of the runtime, no row that a command or another agent wrote. */
const isPersons = (turn: Message): boolean =>
  turn.role === "user" &&
  turn.metadata?.runtimeContinuation === undefined &&
  syntheticTurnTag(turn) === undefined &&
  !isRuntimeGeneratedUserMessage(turn);

export function turnRecallQuery(asked: string, history: readonly Message[]): string {
  if (!saysLittle(asked)) return asked;
  const before = history.filter((turn) => isPersons(turn) && !saysLittle(wordsOf(turn))).at(-1);
  return before === undefined ? asked : `${wordsOf(before)}\n${asked}`;
}

const UNSPACED =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

const tellingWords = (asked: string): readonly string[] =>
  wordsIn(asked).filter((word) => [...word].length >= (UNSPACED.test(word) ? 2 : 3));

/** The short message by itself, when it has a word that a fact can have too ("Landlord name?"). */
export function ownRecallText(asked: string, history: readonly Message[]): string | undefined {
  return turnRecallQuery(asked, history) !== asked && tellingWords(asked).length > 0
    ? asked
    : undefined;
}

/** What the wider search found, with the hits that have a word of the short message before it, in half of the `places` at most. */
export function ownHitsFirst<
  Hit extends { readonly record: { readonly id: string; readonly content: string } },
>(asked: string, own: readonly Hit[], wide: readonly Hit[], places: number): Hit[] {
  const telling = tellingWords(asked);
  const named = own.filter(({ record }) => {
    const content = record.content.toLowerCase();
    const words = new Set(wordsIn(content));
    return telling.some((word) => (UNSPACED.test(word) ? content.includes(word) : words.has(word)));
  });
  const hits = new Map<string, Hit>();
  for (const hit of [...named.slice(0, Math.ceil(places / 2)), ...wide, ...named]) {
    if (!hits.has(hit.record.id)) hits.set(hit.record.id, hit);
  }
  return [...hits.values()];
}

/** How many facts stand before a message. */
export const FACTS_BEFORE_A_MESSAGE = 5;

/**
 * The search for the facts of a message, without the playbooks that were made only of messages which stand in the chat. `isFact`
 * tells the facts from the rest of what the store finds.
 */
export async function searchFactsOfTurn(
  find: (text: string) => Promise<MemorySearchResult[]>,
  asked: string,
  history: readonly Message[],
  isFact: (hit: MemorySearchResult) => boolean,
): Promise<MemorySearchResult[]> {
  const isSaid = playbooksIn(history);
  const search = async (text: string): Promise<MemorySearchResult[]> =>
    filterRelevantFactHits(text, (await find(text)).filter((hit) => !isSaid(hit)));
  const own = ownRecallText(asked, history);
  const wide = search(turnRecallQuery(asked, history));
  if (own === undefined) return wide;
  // The message's own search is an extra one: without it the turn still has what the wider one finds.
  const found = await search(own).catch(() => []);
  return ownHitsFirst(own, found.filter(isFact), await wide, FACTS_BEFORE_A_MESSAGE);
}
const RECALL_STOPWORDS: ReadonlySet<string> = new Set([
  "the", "and", "for", "that", "this", "with", "from", "have", "has", "had", "what", "when", "where",
  "which", "who", "why", "how", "does", "did", "are", "was", "were", "been", "being", "can", "could",
  "should", "would", "will", "shall", "may", "might", "must", "not", "but", "all", "any", "our",
  "your", "their", "them", "they", "its", "about", "into", "over", "under", "between", "through",
  "across", "without", "within", "before", "after", "during", "against", "than", "then", "also",
  "only", "just", "some", "such", "each", "every", "more", "most", "other", "using", "used", "use",
  "uses", "there", "here", "dont", "please", "tell", "show", "give", "make", "take", "know",
  "need", "want", "like", "get", "got", "one", "two", "three", "out", "off", "now", "well",
  "in", "on", "of", "to", "at", "by", "is", "as", "an", "or", "it", "we", "be", "do", "if", "up", "so", "my", "us", "no", "he", "me",
]);

/** Generic CS / engineering / calendar words that must not trigger a solo 1-word recall hit on an unrelated turn. */
const GENERIC_SINGLETON_TERMS: ReadonlySet<string> = new Set([
  "search", "python", "rust", "sql", "key", "keys", "window", "windows", "storage", "heap",
  "memory", "function", "functions", "control", "controls", "mode", "run", "runs", "running",
  "code", "file", "files", "data", "test", "tests", "testing", "server", "servers", "client",
  "clients", "network", "system", "time", "line", "lines", "list", "type", "types", "name",
  "names", "value", "values", "state", "error", "errors", "check", "checks", "update", "updates",
  "build", "builds", "service", "services", "process", "cache", "thread", "threads", "lock",
  "locks", "queue", "queues", "event", "events", "log", "logs", "port", "host", "url", "api",
  "http", "json", "text", "string", "number", "date", "day", "days", "hour", "hours", "minute",
  "minutes", "second", "seconds", "week", "weekly", "month", "monthly", "year", "yearly", "daily",
  "nightly", "utc", "hash", "tree", "trees", "graph", "sort", "array", "path", "node", "nodes",
  "table", "query", "index", "indexing", "token", "tokens", "binary", "read", "write", "split",
  "merge", "stream", "layer", "shared", "secret", "secrets", "group", "groups", "order", "rate",
  "limit", "rule", "rules", "flag", "flags", "script", "scripts", "image", "images", "version",
  "branch", "main", "first", "last", "new", "old", "same", "user", "users", "project", "projects",
  "production", "staging", "engine", "engines", "rolling", "average", "cluster", "isolated",
  "example", "explain", "compare", "implement", "derive", "prevent", "establish", "validates",
  "strict", "generic", "difference", "solution", "form", "work", "works", "start", "starts",
  "live", "lives", "store", "stores", "stored", "keep", "kept", "handle", "handles", "manage",
  "managed", "require", "requires", "required", "behind", "inside", "per",
]);

function querySpecificIdentifiers(text: string): ReadonlySet<string> {
  const specific = new Set<string>();
  const rawTokens = text.match(/[A-Za-z0-9_./:-]+/gu) ?? [];
  for (const tok of rawTokens) {
    const clean = tok.replace(/^[.,;:!?()"']+|[.,;:!?()"']+$/gu, "");
    if (clean.length < 3) continue;
    const hasDigitOrPunct = /[0-9_/-]/u.test(clean);
    const hasInnerOrAllUpper = /[a-z][A-Z]/u.test(clean) || (/^[A-Z]{2,}$/u.test(clean) && !GENERIC_SINGLETON_TERMS.has(clean.toLowerCase()));
    if (hasDigitOrPunct || hasInnerOrAllUpper) {
      specific.add(clean.toLowerCase());
      for (const part of clean.toLowerCase().split(/[^a-z0-9]+/u)) {
        if (part.length >= 3 && !GENERIC_SINGLETON_TERMS.has(part) && !RECALL_STOPWORDS.has(part)) specific.add(part);
      }
    }
  }
  return specific;
}

function discriminativeTerms(text: string): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const w of wordsIn(text)) {
    if ([...w].length < 2 || RECALL_STOPWORDS.has(w) || seen.has(w)) continue;
    seen.add(w);
    out.push(w);
  }
  return out;
}

const DIRECT_PERSONAL_OR_PROJECT_LOOKUP =
  /\b(?:my|our|user['’]?s)\b/iu;

const DIRECT_PROJECT_QUESTION_RE =
  /^(?:what|which|where|who|whose|when)\b/iu;

const DIRECT_LOOKUP_ATTRIBUTE_TERMS: ReadonlySet<string> = new Set([
  "name", "names", "port", "host", "branch", "url", "role", "time", "date", "day", "mode",
  "project", "user", "version", "key", "keys", "rule", "rules", "flag", "flags", "limit",
  "order", "group", "path", "node", "cluster", "server", "service", "storage", "cache",
  "database", "db", "region", "language", "timezone", "email", "address", "phone",
  "api", "backend", "frontend", "cli", "sdk", "repo", "app", "build", "deploy",
  "pipeline", "queue", "cron", "release", "staging", "production", "gateway", "runner",
]);

function matchedTermCount(
  queryTerms: readonly string[],
  specificIds: ReadonlySet<string>,
  content: string,
  allowDirectAttributeSingleton: boolean,
): { readonly count: number; readonly hasSpecific: boolean } {
  const lower = content.toLowerCase();
  const contentWords = new Set(wordsIn(lower));
  let count = 0;
  let hasSpecific = false;
  for (const term of queryTerms) {
    const matched = UNSPACED.test(term)
      ? lower.includes(term)
      : contentWords.has(term) || (term.length >= 4 && [...contentWords].some((cw) => cw.startsWith(term) || term.startsWith(cw)));
    if (!matched) continue;
    count += 1;
    if (
      specificIds.has(term) ||
      UNSPACED.test(term) ||
      (term.length >= 3 && !GENERIC_SINGLETON_TERMS.has(term)) ||
      (allowDirectAttributeSingleton && DIRECT_LOOKUP_ATTRIBUTE_TERMS.has(term))
    ) {
      hasSpecific = true;
    }
  }
  return { count, hasSpecific };
}

/**
 * Calibrated lexical relevance & negative-abstention gate for TUI pre-turn recall.
 * Eliminates single-stopword / generic-CS false positives while preserving exact-keyword,
 * specific-identifier, "what do you know about me?", and real semantic-embedding hits.
 */
export function filterRelevantFactHits(
  asked: string,
  hits: readonly MemorySearchResult[],
): MemorySearchResult[] {
  if (hits.length === 0) return [];
  const queryTerms = discriminativeTerms(asked);
  const specificIds = querySpecificIdentifiers(asked);
  const allowDirectAttributeSingleton =
    (queryTerms.length <= 2 && DIRECT_PERSONAL_OR_PROJECT_LOOKUP.test(asked)) ||
    (queryTerms.length <= 3 && DIRECT_PROJECT_QUESTION_RE.test(asked.trim()));

  const scored: Array<{
    readonly hit: MemorySearchResult;
    readonly overlap: number;
    readonly bypass: boolean;
  }> = [];

  for (const hit of hits) {
    const reason = Object.hasOwn(hit, "reason") ? hit.reason : undefined;
    const signals = Object.hasOwn(hit, "signals") ? hit.signals : undefined;
    if (reason === "saved about the person" || (reason === undefined && signals === undefined)) {
      scored.push({ hit, overlap: 99, bypass: true });
      continue;
    }
    const embCosine =
      signals !== undefined && signals !== null && typeof signals === "object" && Object.hasOwn(signals, "embeddingCosine")
        ? (signals as { readonly embeddingCosine?: unknown }).embeddingCosine
        : undefined;
    if (typeof embCosine === "number" && embCosine >= 0.4) {
      scored.push({ hit, overlap: 10, bypass: true });
      continue;
    }
    if (queryTerms.length === 0) continue;
    const { count, hasSpecific } = matchedTermCount(queryTerms, specificIds, hit.record.content, allowDirectAttributeSingleton);
    if (count >= 2 || (count === 1 && hasSpecific)) {
      scored.push({ hit, overlap: count, bypass: false });
    }
  }

  if (scored.length === 0) return [];
  const lexicalEntries = scored.filter((e) => !e.bypass);
  const bestOverlap = lexicalEntries.reduce((m, e) => Math.max(m, e.overlap), 0);
  const bestScore = lexicalEntries.reduce((m, e) => Math.max(m, e.hit.score), 0);

  return scored
    .filter((entry) => {
      if (entry.bypass) return true;
      if (bestOverlap >= 2) {
        if (entry.overlap < 2) return false;
        if (bestScore > 0 && entry.hit.score < bestScore * 0.55) return false;
        return true;
      }
      if (bestScore > 0 && entry.hit.score < bestScore * 0.7) return false;
      return true;
    })
    .map((entry) => entry.hit);
}
