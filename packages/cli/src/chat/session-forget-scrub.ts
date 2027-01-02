/**
 * Lazy-loaded safe JSON session-store & trajectory scrubber for confirmed `/forget` erasure.
 * Scrubs forgotten facts, pronoun-swapped recalled paraphrases, and assigned values of
 * explicitly declared secret/credential/code facts inside parsed JSON text fields while
 * keeping structural JSON keys untouched, preserving `0o600` permissions and original
 * timestamps on closed historical sessions, leaving unrelated chats byte-identical,
 * scrubbing `index.json` entry-by-entry, scrubbing `trajectories.jsonl` row-by-row, and
 * keeping the active session in sync with `ChatSessionStoreV2`.
 */
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { DurableRunStore, JsonObject, Message } from "@omega/core";
import { ownField, regExpExec, regExpTest } from "../own-fields.js";
import { scrubInputHistoryFile, tuiInputHistoryFilePath } from "./tui/input-history-store.js";

const SCRUBBABLE_SESSION_TEXT_KEYS: ReadonlySet<string> = new Set([
  "content",
  "text",
  "preview",
  "chatPreview",
  "firstMessage",
  "lastMessage",
  "finalOutput",
  "title",
  "summary",
  "input",
  "output",
]);

const SCRUBBABLE_TRAJECTORY_TEXT_KEYS: ReadonlySet<string> = new Set([
  "content",
  "text",
  "preview",
  "chatPreview",
  "firstMessage",
  "lastMessage",
  "finalOutput",
  "title",
  "summary",
  "input",
  "output",
  "goal",
  "lessons",
  "outcomeSummary",
  "prompt",
  "response",
  "answer",
  "detail",
  "note",
]);

const TRIVIAL_VALUE_STOPWORDS: ReadonlySet<string> = new Set([
  "true",
  "false",
  "none",
  "null",
  "yes",
  "no",
  "here",
  "there",
  "this",
  "that",
  "these",
  "those",
  "always",
  "never",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
  "january",
  "february",
  "march",
  "april",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
]);

interface FactForgetMatcher {
  /** Exact sentence + trimmed-punctuation + my/our -> your swaps (safe across all chats). */
  readonly strictPhraseMatchers: readonly RegExp[];
  /** Additional I/we -> you swaps (active chat only; never applied to unrelated closed chats). */
  readonly activeOnlyPhraseMatchers: readonly RegExp[];
  /** Assigned value matchers applied ONLY when `hasPhraseMatch === true` in that chat. */
  readonly phrasePairedValueMatchers: readonly RegExp[];
  /** Cross-chat explicit secret value matchers (only from `extractExplicitSecretValues`). */
  readonly explicitSecretMatchers: readonly RegExp[];
  /** Short 3-digit PIN matchers (applied ONLY in active chat or when `hasPhraseMatch === true`). */
  readonly shortPinMatchers: readonly RegExp[];
}

interface ForgetMatcherBundle {
  readonly facts: readonly FactForgetMatcher[];
  readonly explicitSecretValues: readonly string[];
  readonly strictPhraseVariants: readonly string[];
}

function escapeRegExp(s: string): string {
  let out = "";
  for (const ch of s) {
    out += ".*+?^${}()|[]\\".includes(ch) ? `\\${ch}` : ch;
  }
  return out;
}

function replaceAllRegExp(
  text: string,
  re: RegExp,
  replacement: string,
): { readonly next: string; readonly changed: boolean } {
  re.lastIndex = 0;
  let out = "";
  let pos = 0;
  let changed = false;
  for (;;) {
    const m = regExpExec(re, text);
    if (m === null) break;
    out += text.slice(pos, m.index) + replacement;
    pos = m.index + Math.max(1, m[0].length);
    changed = true;
    if (!re.global) break;
    if (m[0].length === 0) re.lastIndex = pos;
  }
  return changed ? { next: out + text.slice(pos), changed: true } : { next: text, changed: false };
}

function normalizeFactLine(fact: string): string {
  const collapsed = replaceAllRegExp(fact, /\s+/gu, " ").next.trim();
  return replaceAllRegExp(collapsed, /[.!?。।]+$/gu, "").next.trim();
}

function stripOuterQuotesAndPunct(raw: string): string {
  let s = raw.trim();
  while (s.length > 0 && "\"'“‘`([<".includes(s[0]!)) s = s.slice(1).trim();
  while (s.length > 0 && "\"'”’`.,;!?。।)]>".includes(s[s.length - 1]!)) s = s.slice(0, -1).trim();
  return s;
}

function splitAtClauseBoundary(rhs: string): string {
  const m = regExpExec(/\s+(?:and|but|for|on|at|in|since|until)\s+|[,;]/iu, rhs);
  return (m === null ? rhs : rhs.slice(0, m.index)).trim();
}

/**
 * Matches only facts where a secret/credential/code noun stands directly before `is`/`was`/`=`/`:`
 * (optionally with a short `for|of|at|from|used for` qualifier up to 40 chars).
 */
function parseExplicitSecretAssignment(fact: string):
  | {
      readonly head: string;
      readonly rawRhs: string;
      readonly quotedInner?: string;
      readonly rhs: string;
      readonly one: string;
    }
  | undefined {
  const cleaned = normalizeFactLine(fact);
  if (cleaned.length === 0) return undefined;
  const m = regExpExec(
    /\b(password|passcode|passphrase|safe\s+word|secret\s+word|(?:api|access|private|secret)[- ]?key|(?:pin|token|badge|secret|(?:lock(?:er)?|door|gate|alarm|badge|safe|secret|pin|entry|security)\s+(?:code|number|combination)))(?:\s+(?:for|of|at|from|used\s+for)\s+[^=:]{1,40}?)?\s*(?:\b(?:is|was)\b|[=:])\s*(.+)$/iu,
    cleaned,
  );
  if (m === null || m[1] === undefined || m[2] === undefined) return undefined;
  const head = m[1].trim();
  const rawRhs = m[2].trim();
  const quoted = regExpExec(/^["'“‘`]([^"'”’`]{3,80})["'”’`]/u, rawRhs);
  const quotedInner = quoted?.[1]?.trim();
  const rhs = stripOuterQuotesAndPunct(splitAtClauseBoundary(rawRhs));
  const firstPart = rhs.split(" ")[0] ?? "";
  const one = stripOuterQuotesAndPunct(firstPart);
  return {
    head,
    rawRhs,
    ...(quotedInner !== undefined && quotedInner.length >= 3 ? { quotedInner } : {}),
    rhs,
    one,
  };
}

function extractExplicitSecretValues(fact: string): readonly string[] {
  const parsed = parseExplicitSecretAssignment(fact);
  if (parsed === undefined) return [];
  if (parsed.quotedInner !== undefined) {
    if (TRIVIAL_VALUE_STOPWORDS.has(parsed.quotedInner.toLowerCase())) return [];
    return [parsed.quotedInner];
  }
  const { head, rhs, one } = parsed;
  if (one.length >= 4 && regExpTest(/\d/u, one) && !regExpTest(/^https?:\/\//iu, one)) {
    return [one];
  }
  if (
    regExpTest(/^(?:password|passcode|passphrase|safe\s+word|secret\s+word)$/iu, head) &&
    rhs.length >= 4 &&
    rhs.length <= 80 &&
    !TRIVIAL_VALUE_STOPWORDS.has(rhs.toLowerCase()) &&
    !regExpTest(/^https?:\/\//iu, rhs) &&
    !regExpTest(
      /^(?:stored|kept|saved|managed|hashed|encrypted|located|configured|set|generated|rotated|shared|required|optional|enabled|disabled|unknown|unset|none|empty|in|on|at|from|with|under|inside|see|check|ask)\b/iu,
      rhs,
    )
  ) {
    return [rhs];
  }
  return [];
}

function extractShortPinValues(fact: string): readonly string[] {
  const parsed = parseExplicitSecretAssignment(fact);
  if (parsed === undefined) return [];
  if (
    regExpTest(
      /^(?:pin|(?:pin|door|gate|alarm|lock(?:er)?|safe|entry|security)\s+(?:code|number|combination))$/iu,
      parsed.head,
    ) &&
    regExpTest(/^\d{3,12}$/u, parsed.one)
  ) {
    return [parsed.one];
  }
  return [];
}

/**
 * True strictly when `extractDistinctiveFactTokens([fact]).length > 0` (the fact explicitly
 * declares a cross-chat scrubbable secret/credential/code value).
 */
export function isExplicitSecretFact(fact: string): boolean {
  return extractExplicitSecretValues(fact).length > 0;
}

/**
 * Extracts assigned values for same-chat (`hasPhraseMatch === true`) scrubbing from a
 * declarative fact. Never used cross-chat unless `extractExplicitSecretValues` qualifies it.
 */
export function extractAssignedFactValues(fact: string): readonly string[] {
  const explicit = extractExplicitSecretValues(fact);
  const out = new Set<string>(explicit);
  const cleaned = normalizeFactLine(fact);
  if (cleaned.length === 0) return [...out];
  const assignMatch = regExpExec(
    /(?:\b(?:is|are|was|called|named|set\s+to)\s+|(?::=|[=:])\s*)(.+)$/iu,
    cleaned,
  );
  if (assignMatch?.[1] !== undefined) {
    const rawRhs = assignMatch[1].trim();
    const quoted = regExpExec(/^["'“‘`]([^"'”’`]{3,80})["'”’`]/u, rawRhs);
    if (quoted?.[1] !== undefined) {
      const inner = quoted[1].trim();
      if (inner.length >= 4 && !TRIVIAL_VALUE_STOPWORDS.has(inner.toLowerCase())) out.add(inner);
    } else {
      const clause = stripOuterQuotesAndPunct(splitAtClauseBoundary(rawRhs));
      const one = stripOuterQuotesAndPunct(clause.split(" ")[0] ?? "");
      if (
        one.length >= 4 &&
        one.length <= 80 &&
        !TRIVIAL_VALUE_STOPWORDS.has(one.toLowerCase()) &&
        !regExpTest(/^https?:\/\//iu, one) &&
        clause === one
      ) {
        out.add(one);
      }
    }
  }
  return [...out].sort((a, b) => b.length - a.length);
}

/**
 * Extracts standalone values that may be scrubbed cross-chat ONLY from facts that explicitly
 * declare a secret/credential/code value right before `is`/`was`/`=`/`:`.
 */
export function extractDistinctiveFactTokens(facts: readonly string[]): readonly string[] {
  const out = new Set<string>();
  for (const fact of facts) {
    for (const val of extractExplicitSecretValues(fact)) {
      out.add(val);
    }
  }
  return [...out].sort((a, b) => b.length - a.length);
}

function swapPossessivePronouns(sentence: string): readonly string[] {
  const variants = new Set<string>();
  const swapped = sentence.replace(
    /\b(?:the\s+user['’]s|my|your|mine|yours|myself|yourself|our|ours|ourselves)\b/giu,
    (match) => {
      const m = match.toLowerCase().replace(/\s+/gu, " ");
      if (m === "the user's" || m === "the user’s") return "your";
      if (m === "my" || m === "our") return "your";
      if (m === "your") return "my";
      if (m === "mine" || m === "ours") return "yours";
      if (m === "yours") return "mine";
      if (m === "myself") return "yourself";
      if (m === "ourselves") return "yourselves";
      if (m === "yourself") return "myself";
      return match;
    },
  );
  if (swapped.toLowerCase() !== sentence.toLowerCase()) {
    variants.add(swapped);
    const trimmed = replaceAllRegExp(swapped, /[.!?。।]+$/gu, "").next.trim();
    if (trimmed.length > 0) variants.add(trimmed);
  }
  return [...variants];
}

function swapSubjectPronounsForActiveChat(sentence: string): readonly string[] {
  const variants = new Set<string>();
  const swapped = sentence.replace(
    /\b(?:the\s+user['’]s|i\s+am|you\s+are|we\s+are|my|your|mine|yours|myself|yourself|our|ours|ourselves|i['’]m|you['’]re|i['’]ve|you['’]ve|we['’]re|we['’]ve|me|us|i|we)\b/giu,
    (match) => {
      const m = match.toLowerCase().replace(/\s+/gu, " ");
      if (m === "the user's" || m === "the user’s" || m === "my" || m === "our") return "your";
      if (m === "your") return "my";
      if (m === "mine" || m === "ours") return "yours";
      if (m === "yours") return "mine";
      if (m === "myself") return "yourself";
      if (m === "ourselves") return "yourselves";
      if (m === "yourself") return "myself";
      if (m === "i am" || m === "we are") return "you are";
      if (m === "you are") return "I am";
      if (m === "i'm" || m === "i’m" || m === "we're" || m === "we’re") return "you're";
      if (m === "you're" || m === "you’re") return "I'm";
      if (m === "i've" || m === "i’ve" || m === "we've" || m === "we’ve") return "you've";
      if (m === "you've" || m === "you’ve") return "I've";
      if (m === "me" || m === "us" || m === "i" || m === "we") return "you";
      return match;
    },
  );
  if (swapped.toLowerCase() !== sentence.toLowerCase()) {
    variants.add(swapped);
    const trimmed = replaceAllRegExp(swapped, /[.!?。।]+$/gu, "").next.trim();
    if (trimmed.length > 0) variants.add(trimmed);
  }
  return [...variants];
}

function buildPhraseRegExp(needle: string): RegExp {
  const escaped = replaceAllRegExp(escapeRegExp(needle), /\s+/gu, "\\s+").next;
  const lead = regExpTest(/^[A-Za-z0-9_]/u, needle) ? "(?<![A-Za-z0-9_])" : "";
  const trail = regExpTest(/[A-Za-z0-9_]$/u, needle) ? "(?![A-Za-z0-9_])" : "";
  return new RegExp(`${lead}${escaped}${trail}`, "giu");
}

function buildValueRegExp(value: string): RegExp {
  const escaped = replaceAllRegExp(escapeRegExp(value), /\s+/gu, "\\s+").next;
  const lead = regExpTest(/^[A-Za-z0-9_-]/u, value) ? "(?<![A-Za-z0-9_-])" : "";
  const trail = regExpTest(/[A-Za-z0-9_-]$/u, value) ? "(?![A-Za-z0-9_-])" : "";
  return new RegExp(`${lead}${escaped}${trail}`, "giu");
}

function buildForgetMatcherBundle(erasedFacts: readonly string[]): ForgetMatcherBundle {
  const factMatchers: FactForgetMatcher[] = [];
  const explicitSecretValues = new Set<string>();
  const allStrictPhraseVariants = new Set<string>();

  for (const fact of erasedFacts) {
    const strictSeen = new Set<string>();
    const strictNeedles: string[] = [];
    const activeOnlySeen = new Set<string>();
    const activeOnlyNeedles: string[] = [];

    const pushStrict = (candidate: string): void => {
      const words = candidate.split(/\s+/u).filter((w) => w.length > 0);
      if (candidate.length < 8 && words.length < 2) return;
      if (candidate.length < 6) return;
      const key = candidate.toLowerCase();
      if (strictSeen.has(key)) return;
      strictSeen.add(key);
      strictNeedles.push(candidate);
      allStrictPhraseVariants.add(candidate);
    };

    const pushActiveOnly = (candidate: string): void => {
      const words = candidate.split(/\s+/u).filter((w) => w.length > 0);
      if (candidate.length < 8 && words.length < 2) return;
      if (candidate.length < 6) return;
      const key = candidate.toLowerCase();
      if (strictSeen.has(key) || activeOnlySeen.has(key)) return;
      activeOnlySeen.add(key);
      activeOnlyNeedles.push(candidate);
    };

    const collapsed = replaceAllRegExp(fact, /\s+/gu, " ").next.trim();
    const trimmed = replaceAllRegExp(collapsed, /[.!?。।]+$/gu, "").next.trim();
    const base = [collapsed, trimmed];
    for (const candidate of base) {
      pushStrict(candidate);
      for (const variant of swapPossessivePronouns(candidate)) {
        pushStrict(variant);
      }
      for (const variant of swapSubjectPronounsForActiveChat(candidate)) {
        pushActiveOnly(variant);
      }
    }

    strictNeedles.sort((a, b) => b.length - a.length);
    activeOnlyNeedles.sort((a, b) => b.length - a.length);
    const strictPhraseMatchers = strictNeedles.map(buildPhraseRegExp);
    const activeOnlyPhraseMatchers = activeOnlyNeedles.map(buildPhraseRegExp);

    const explicitValues = extractExplicitSecretValues(fact);
    for (const val of explicitValues) explicitSecretValues.add(val);
    const explicitSecretMatchers = explicitValues.map(buildValueRegExp);

    const pairedValues = extractAssignedFactValues(fact);
    const phrasePairedValueMatchers = pairedValues.map(buildValueRegExp);

    const shortPins = extractShortPinValues(fact).filter((p) => !explicitValues.includes(p));
    const shortPinMatchers = shortPins.map(buildValueRegExp);

    if (
      strictPhraseMatchers.length > 0 ||
      activeOnlyPhraseMatchers.length > 0 ||
      explicitSecretMatchers.length > 0 ||
      shortPinMatchers.length > 0
    ) {
      factMatchers.push({
        strictPhraseMatchers,
        activeOnlyPhraseMatchers,
        phrasePairedValueMatchers,
        explicitSecretMatchers,
        shortPinMatchers,
      });
    }
  }

  return {
    facts: factMatchers,
    explicitSecretValues: [...explicitSecretValues].sort((a, b) => b.length - a.length),
    strictPhraseVariants: [...allStrictPhraseVariants].sort((a, b) => b.length - a.length),
  };
}

function activeMatchersForDocument(
  documentText: string,
  bundle: ForgetMatcherBundle,
  isCurrentActiveChat: boolean,
): readonly RegExp[] {
  const active: RegExp[] = [];
  for (const entry of bundle.facts) {
    const phraseSet = isCurrentActiveChat
      ? [...entry.strictPhraseMatchers, ...entry.activeOnlyPhraseMatchers]
      : entry.strictPhraseMatchers;
    let hasPhraseMatch = false;
    for (const re of phraseSet) {
      re.lastIndex = 0;
      if (regExpTest(re, documentText)) {
        hasPhraseMatch = true;
        break;
      }
    }
    if (hasPhraseMatch) {
      active.push(...phraseSet);
      active.push(...entry.phrasePairedValueMatchers);
      active.push(...entry.shortPinMatchers);
    } else {
      if (entry.explicitSecretMatchers.length > 0) {
        active.push(...entry.explicitSecretMatchers);
      }
      if (isCurrentActiveChat && entry.shortPinMatchers.length > 0) {
        active.push(...entry.shortPinMatchers);
      }
    }
  }
  return active;
}

function collectScrubbableText(
  value: unknown,
  allowedKeys: ReadonlySet<string> = SCRUBBABLE_SESSION_TEXT_KEYS,
  insideAllowedTextField = false,
  out: string[] = [],
): string {
  if (typeof value === "string") {
    if (insideAllowedTextField) out.push(value);
    return out.join("\n");
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectScrubbableText(item, allowedKeys, insideAllowedTextField, out);
    }
    return out.join("\n");
  }
  if (value !== null && typeof value === "object") {
    for (const key of Object.keys(value)) {
      const child = ownField(value as Record<string, unknown>, key);
      collectScrubbableText(child, allowedKeys, allowedKeys.has(key), out);
    }
    return out.join("\n");
  }
  return out.join("\n");
}

function scrubStringWithMatchers(
  text: string,
  matchers: readonly RegExp[],
): { readonly next: string; readonly changed: boolean } {
  let cur = text;
  let changed = false;
  for (const re of matchers) {
    const res = replaceAllRegExp(cur, re, "[forgotten]");
    if (res.changed) {
      cur = res.next;
      changed = true;
    }
  }
  return { next: cur, changed };
}

function scrubSessionJsonValue(
  value: unknown,
  matchers: readonly RegExp[],
  insideAllowedTextField = false,
  allowedKeys: ReadonlySet<string> = SCRUBBABLE_SESSION_TEXT_KEYS,
): { readonly next: unknown; readonly changed: boolean } {
  if (typeof value === "string") {
    if (!insideAllowedTextField) return { next: value, changed: false };
    return scrubStringWithMatchers(value, matchers);
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const res = scrubSessionJsonValue(item, matchers, insideAllowedTextField, allowedKeys);
      if (res.changed) changed = true;
      return res.next;
    });
    return { next: changed ? next : value, changed };
  }
  if (value !== null && typeof value === "object") {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      const child = ownField(value as Record<string, unknown>, key);
      const allowChildText = allowedKeys.has(key);
      const res = scrubSessionJsonValue(child, matchers, allowChildText, allowedKeys);
      if (res.changed) changed = true;
      out[key] = res.next;
    }
    return { next: changed ? out : value, changed };
  }
  return { next: value, changed: false };
}

export function scrubInMemoryHistoryWithMatchers(
  history: Message[],
  erasedFacts: readonly string[],
): number {
  const bundle = buildForgetMatcherBundle(erasedFacts);
  if (bundle.facts.length === 0) return 0;
  const historyText = history
    .map((m) =>
      typeof m.content === "string"
        ? m.content
        : Array.isArray(m.content)
          ? m.content.map((p) => (p.type === "text" ? p.text : "")).join(" ")
          : "",
    )
    .join("\n");
  const matchers = activeMatchersForDocument(historyText, bundle, true);
  if (matchers.length === 0) return 0;
  let modified = 0;
  for (let i = 0; i < history.length; i += 1) {
    const msg = history[i]!;
    if (typeof msg.content === "string") {
      const res = scrubStringWithMatchers(msg.content, matchers);
      if (res.changed) {
        history[i] = { ...msg, content: res.next };
        modified += 1;
      }
    } else if (Array.isArray(msg.content)) {
      let partChanged = false;
      const nextParts = msg.content.map((part) => {
        if (part.type === "text" && typeof part.text === "string") {
          const res = scrubStringWithMatchers(part.text, matchers);
          if (res.changed) {
            partChanged = true;
            return { ...part, text: res.next };
          }
        }
        return part;
      });
      if (partChanged) {
        history[i] = { ...msg, content: nextParts };
        modified += 1;
      }
    }
  }
  return modified;
}

function collectSessionFiles(sessionStorePath: string): {
  readonly recordFiles: string[];
  readonly indexFile?: string;
  readonly searchIndexFile?: string;
} {
  const recordFiles: string[] = [];
  const isV2Dir =
    existsSync(sessionStorePath) &&
    (() => {
      try {
        return statSync(sessionStorePath).isDirectory();
      } catch {
        return false;
      }
    })();
  if (existsSync(sessionStorePath) && !isV2Dir) recordFiles.push(sessionStorePath);
  const v2Dir = isV2Dir
    ? sessionStorePath
    : path.join(path.dirname(sessionStorePath), "chat-sessions.v2");
  const idxFile = path.join(v2Dir, "index.json");
  const searchIdxFile = path.join(v2Dir, "search-index.json");
  const recDir = path.join(v2Dir, "records");
  if (existsSync(recDir)) {
    try {
      for (const entry of readdirSync(recDir)) {
        if (entry.endsWith(".json")) recordFiles.push(path.join(recDir, entry));
      }
    } catch {
      // Best-effort directory scan.
    }
  }
  return {
    recordFiles,
    ...(existsSync(idxFile) ? { indexFile: idxFile } : {}),
    ...(existsSync(searchIdxFile) ? { searchIndexFile: searchIdxFile } : {}),
  };
}

function collectTrajectoryJsonlFiles(
  sessionStorePath: string,
  env?: NodeJS.ProcessEnv,
): readonly string[] {
  const files = new Set<string>();
  const maybeAdd = (file: string): void => {
    try {
      if (!existsSync(file)) return;
      const st = lstatSync(file);
      if (st.isSymbolicLink() || !st.isFile()) return;
      files.add(path.resolve(file));
    } catch {
      // Ignore unreadable paths.
    }
  };

  const resolvedStore = path.resolve(sessionStorePath);
  const storeParent = path.dirname(resolvedStore);
  maybeAdd(path.join(storeParent, "trajectories.jsonl"));
  maybeAdd(path.join(storeParent, "trajectories", "trajectories.jsonl"));
  if (path.basename(resolvedStore) === "chat-sessions.v2") {
    maybeAdd(path.join(path.dirname(storeParent), ".omega", "trajectories.jsonl"));
  }

  if (env !== undefined) {
    const profileDir = path.dirname(tuiInputHistoryFilePath(env));
    maybeAdd(path.join(profileDir, "trajectories.jsonl"));
    const trajDir = path.join(profileDir, "trajectories");
    if (existsSync(trajDir)) {
      try {
        for (const entry of readdirSync(trajDir)) {
          if (entry.endsWith(".jsonl")) maybeAdd(path.join(trajDir, entry));
        }
      } catch {
        // Best-effort directory scan.
      }
    }
  }

  return [...files];
}

function writeAtomic600(file: string, content: string): void {
  const tmp = `${file}.forget.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // Best-effort mode hardening.
  }
  renameSync(tmp, file);
}

/**
 * Scrubs `index.json` strictly entry-by-entry so a phrase match in Chat A never causes
 * Chat B's summary line to be scrubbed.
 */
function scrubIndexFileEntryByEntry(indexFile: string, bundle: ForgetMatcherBundle): boolean {
  try {
    const raw = readFileSync(indexFile, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object") return false;

    if (Array.isArray(parsed)) {
      let anyChanged = false;
      const nextEntries = parsed.map((entry) => {
        const entryText = collectScrubbableText(entry, SCRUBBABLE_SESSION_TEXT_KEYS, false);
        const matchers = activeMatchersForDocument(entryText, bundle, false);
        if (matchers.length === 0) return entry;
        const res = scrubSessionJsonValue(entry, matchers, false, SCRUBBABLE_SESSION_TEXT_KEYS);
        if (res.changed) anyChanged = true;
        return res.next;
      });
      if (!anyChanged) return false;
      writeAtomic600(indexFile, JSON.stringify(nextEntries, null, 2));
      return true;
    }

    for (const listKey of ["entries", "sessions"] as const) {
      const entries = ownField(parsed as Record<string, unknown>, listKey);
      if (!Array.isArray(entries)) continue;
      let anyChanged = false;
      const nextEntries = entries.map((entry) => {
        const entryText = collectScrubbableText(entry, SCRUBBABLE_SESSION_TEXT_KEYS, false);
        const matchers = activeMatchersForDocument(entryText, bundle, false);
        if (matchers.length === 0) return entry;
        const res = scrubSessionJsonValue(entry, matchers, false, SCRUBBABLE_SESSION_TEXT_KEYS);
        if (res.changed) anyChanged = true;
        return res.next;
      });
      if (!anyChanged) return false;
      writeAtomic600(
        indexFile,
        JSON.stringify({ ...(parsed as Record<string, unknown>), [listKey]: nextEntries }, null, 2),
      );
      return true;
    }

    return false;
  } catch {
    return false;
  }
}

/**
 * Scrubs `trajectories.jsonl` strictly row-by-row on parsed JSON string fields, leaving
 * non-matching rows untouched, preserving `0o600` mode, and leaving the file untouched when
 * no row matches.
 */
function scrubTrajectoriesJsonlFiles(
  files: readonly string[],
  bundle: ForgetMatcherBundle,
): number {
  let modifiedFiles = 0;
  for (const file of files) {
    try {
      const raw = readFileSync(file, "utf8");
      const hasTrailingNewline = raw.endsWith("\n");
      const lines = raw.split("\n");
      let fileChanged = false;
      const nextLines = lines.map((line) => {
        if (line.trim().length === 0) return line;
        try {
          const parsed: unknown = JSON.parse(line);
          const rowText = collectScrubbableText(parsed, SCRUBBABLE_TRAJECTORY_TEXT_KEYS, false);
          const matchers = activeMatchersForDocument(rowText, bundle, false);
          if (matchers.length === 0) return line;
          const { next, changed } = scrubSessionJsonValue(
            parsed,
            matchers,
            false,
            SCRUBBABLE_TRAJECTORY_TEXT_KEYS,
          );
          if (!changed) return line;
          fileChanged = true;
          return JSON.stringify(next);
        } catch {
          return line;
        }
      });
      if (!fileChanged) continue;
      const joined = nextLines.join("\n");
      writeAtomic600(file, hasTrailingNewline && !joined.endsWith("\n") ? `${joined}\n` : joined);
      modifiedFiles += 1;
    } catch {
      // Best-effort trajectory scrub.
    }
  }
  return modifiedFiles;
}

export async function scrubForgottenFactsFromSessionStoreImpl(
  sessionStorePath: string,
  erasedFacts: readonly string[],
  _query?: string,
  sessionStore?: DurableRunStore,
  activeSessionRecordId?: string,
  env?: NodeJS.ProcessEnv,
): Promise<number> {
  const bundle = buildForgetMatcherBundle(erasedFacts);
  if (bundle.facts.length === 0) return 0;

  const { recordFiles, indexFile, searchIndexFile } = collectSessionFiles(sessionStorePath);
  const trajectoryFiles = collectTrajectoryJsonlFiles(sessionStorePath, env);
  const hasDiskStore = recordFiles.length > 0 || indexFile !== undefined;
  const isFileBackedStore =
    sessionStore !== undefined &&
    typeof (sessionStore as { readonly toolOutputFolder?: unknown }).toolOutputFolder ===
      "function";

  if (sessionStore !== undefined && (!hasDiskStore || !isFileBackedStore)) {
    let modified = 0;
    try {
      const records = await sessionStore.list();
      for (const record of records) {
        const isActive = activeSessionRecordId !== undefined && record.id === activeSessionRecordId;
        const docText = collectScrubbableText(
          { input: record.input, metadata: record.metadata, output: record.output },
          SCRUBBABLE_SESSION_TEXT_KEYS,
          false,
        );
        const matchers = activeMatchersForDocument(docText, bundle, isActive);
        if (matchers.length === 0) continue;
        const inputRes =
          record.input !== undefined
            ? scrubSessionJsonValue(record.input, matchers, false)
            : { next: undefined, changed: false };
        const metaRes =
          !isActive && record.metadata !== undefined
            ? scrubSessionJsonValue(record.metadata, matchers, false)
            : { next: undefined, changed: false };
        const outputRes =
          record.output !== undefined
            ? scrubSessionJsonValue(record.output, matchers, typeof record.output === "string")
            : { next: undefined, changed: false };
        if (!inputRes.changed && !metaRes.changed && !outputRes.changed) continue;
        await sessionStore.update(record.id, {
          ...(inputRes.changed && inputRes.next !== undefined && typeof inputRes.next === "object"
            ? { input: inputRes.next as NonNullable<typeof record.input> }
            : {}),
          ...(metaRes.changed && metaRes.next !== undefined && typeof metaRes.next === "object"
            ? { metadata: metaRes.next as JsonObject }
            : {}),
          ...(outputRes.changed && outputRes.next !== undefined
            ? { output: outputRes.next as NonNullable<typeof record.output> }
            : {}),
        });
        modified += 1;
      }
    } catch {
      // Best-effort in-memory session store scrub.
    }
    modified += scrubTrajectoriesJsonlFiles(trajectoryFiles, bundle);
    return modified;
  }

  let modified = 0;

  if (sessionStore !== undefined && activeSessionRecordId !== undefined) {
    try {
      const active = await sessionStore.get(activeSessionRecordId);
      if (active !== undefined) {
        const docText = collectScrubbableText(
          { input: active.input, output: active.output },
          SCRUBBABLE_SESSION_TEXT_KEYS,
          false,
        );
        const matchers = activeMatchersForDocument(docText, bundle, true);
        if (matchers.length > 0) {
          const inputRes =
            active.input !== undefined
              ? scrubSessionJsonValue(active.input, matchers, false)
              : { next: undefined, changed: false };
          const outputRes =
            active.output !== undefined
              ? scrubSessionJsonValue(active.output, matchers, typeof active.output === "string")
              : { next: undefined, changed: false };
          if (inputRes.changed || outputRes.changed) {
            await sessionStore.update(active.id, {
              ...(inputRes.changed &&
              inputRes.next !== undefined &&
              typeof inputRes.next === "object"
                ? { input: inputRes.next as NonNullable<typeof active.input> }
                : {}),
              ...(outputRes.changed && outputRes.next !== undefined
                ? { output: outputRes.next as NonNullable<typeof active.output> }
                : {}),
            });
            modified += 1;
          }
        }
      }
    } catch {
      // Best-effort active record input/output scrub.
    }
  }

  for (const file of recordFiles) {
    try {
      const raw = readFileSync(file, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (
        activeSessionRecordId !== undefined &&
        parsed !== null &&
        typeof parsed === "object" &&
        ownField(parsed as Record<string, unknown>, "id") === activeSessionRecordId
      ) {
        continue;
      }
      const docText = collectScrubbableText(parsed, SCRUBBABLE_SESSION_TEXT_KEYS, false);
      const matchers = activeMatchersForDocument(docText, bundle, false);
      if (matchers.length === 0) continue;
      const { next, changed } = scrubSessionJsonValue(parsed, matchers, false);
      if (!changed) continue;
      writeAtomic600(file, JSON.stringify(next, null, 2));
      modified += 1;
    } catch {
      // Never corrupt a session file on partial/non-JSON state.
    }
  }

  if (indexFile !== undefined && scrubIndexFileEntryByEntry(indexFile, bundle)) {
    modified += 1;
  }

  modified += scrubTrajectoriesJsonlFiles(trajectoryFiles, bundle);

  if (searchIndexFile !== undefined) {
    try {
      unlinkSync(searchIndexFile);
    } catch {
      // Best-effort stale search index drop.
    }
  }

  return modified;
}

export async function scrubAfterConfirmedForgetImpl(
  sessionStorePath: string,
  env: NodeJS.ProcessEnv,
  erasedContents: readonly string[],
  query: string,
  sessionStore: DurableRunStore | undefined,
  history?: Message[],
  activeSessionRecordId?: string,
): Promise<void> {
  const bundle = buildForgetMatcherBundle(erasedContents);
  if (history !== undefined) {
    scrubInMemoryHistoryWithMatchers(history, erasedContents);
  }
  scrubInputHistoryFile(
    tuiInputHistoryFilePath(env),
    bundle.strictPhraseVariants.length > 0 ? bundle.strictPhraseVariants : erasedContents,
    query,
    bundle.explicitSecretValues,
  );
  await scrubForgottenFactsFromSessionStoreImpl(
    sessionStorePath,
    erasedContents,
    query,
    sessionStore,
    activeSessionRecordId,
    env,
  );
}
