/**
 * Lazy-loaded safe JSON session-store scrubber for confirmed `/forget` erasure.
 * Scrubs forgotten facts, pronoun-swapped recalled paraphrases, and assigned values of
 * explicitly declared secret/credential/code facts inside parsed JSON text fields while
 * keeping structural JSON keys untouched, preserving `0o600` permissions and original
 * timestamps on closed historical sessions, leaving unrelated chats byte-identical, and
 * keeping the active session in sync with `ChatSessionStoreV2`.
 */
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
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
  "lastMessage",
  "finalOutput",
  "title",
  "summary",
  "input",
  "output",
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
  readonly phraseMatchers: readonly RegExp[];
  readonly assignedValueMatchers: readonly RegExp[];
  readonly isExplicitSecret: boolean;
}

interface ForgetMatcherBundle {
  readonly facts: readonly FactForgetMatcher[];
  readonly explicitSecretValues: readonly string[];
  readonly phraseVariants: readonly string[];
}

function swapPerspectivePronouns(sentence: string): readonly string[] {
  const variants = new Set<string>();
  const swapWord = (tok: string): string => {
    switch (tok.toLowerCase()) {
      case "my":
        return "your";
      case "your":
        return "my";
      case "mine":
        return "yours";
      case "yours":
        return "mine";
      case "myself":
        return "yourself";
      case "yourself":
        return "myself";
      case "our":
        return "your";
      case "ours":
        return "yours";
      case "ourselves":
        return "yourselves";
      case "i'm":
      case "i’m":
        return "you're";
      case "you're":
      case "you’re":
        return "I'm";
      case "i've":
      case "i’ve":
        return "you've";
      case "you've":
      case "you’ve":
        return "I've";
      case "we're":
      case "we’re":
        return "you're";
      case "we've":
      case "we’ve":
        return "you've";
      case "me":
      case "us":
      case "i":
      case "we":
        return "you";
      default:
        return tok;
    }
  };
  const swapped = sentence.replace(
    /\b(?:the\s+user['’]s|i\s+am|you\s+are|we\s+are|my|your|mine|yours|myself|yourself|our|ours|ourselves|i['’]m|you['’]re|i['’]ve|you['’]ve|we['’]re|we['’]ve|me|us|i|we)\b/giu,
    (match) => {
      const m = match.toLowerCase().replace(/\s+/gu, " ");
      if (m === "the user's" || m === "the user’s") return "your";
      if (m === "i am" || m === "we are") return "you are";
      if (m === "you are") return "I am";
      return swapWord(match);
    },
  );
  if (swapped.toLowerCase() !== sentence.toLowerCase()) {
    variants.add(swapped);
    const trimmed = swapped.replace(/[.!?。।]+$/u, "").trim();
    if (trimmed.length > 0) variants.add(trimmed);
  }
  return [...variants];
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * True only when the forgotten fact itself explicitly declares a secret, credential,
 * password, passcode, passphrase, PIN, key, token, lock/locker code, badge, or safe word
 * (excluding non-secret phrases such as "code reviews", "source code", or "primary key").
 */
export function isExplicitSecretFact(fact: string): boolean {
  const cleaned = replaceAllRegExp(fact, /\s+/gu, " ").next.trim();
  const assignMatch = regExpExec(
    /^(.+?)(?:\s+(?:is|are|was|called|named|set\s+to)\b|\s*(?::=|[=:]))/iu,
    cleaned,
  );
  const lhs = assignMatch?.[1] ?? cleaned;
  const sanitized = replaceAllRegExp(
    lhs,
    /\b(?:code\s+(?:reviews?|bases?|styles?|formats?|formatting|quality|coverage|snippets?|blocks?|editors?|owners?|gen|generation|paths?|changes?|freezes?|walkthroughs?)|(?:source|error|status|http|exit|return|zip|postal|area|country|language|currency|color|hex|promo|discount|coupon|qr|bar)\s+codes?|(?:primary|foreign|composite|sort|partition|shard|cache|hash|routing|lookup|map|object|json|yaml|env|config|arrow|enter|escape|shift|tab|hot|shortcut)\s+keys?)\b/giu,
    " ",
  ).next.trim();
  return regExpTest(
    /\b(?:password|passcode|passphrase|secret|pin|api[- ]?key|access[- ]?key|private[- ]?key|key|token|lock(?:er)?(?:\s+code)?|badge|safe\s+word|code)\b/iu,
    sanitized,
  );
}

/**
 * Extracts the assigned value(s) from a declarative fact (e.g. `My wifi password is swordfish99`
 * -> `["swordfish99"]`, `My safe word is "blue heron"` -> `["blue heron"]`).
 */
export function extractAssignedFactValues(
  fact: string,
  explicitSecret = isExplicitSecretFact(fact),
): readonly string[] {
  const cleaned = fact
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/[.!?。।]+$/u, "")
    .trim();
  if (cleaned.length === 0) return [];
  const out = new Set<string>();
  const addCandidate = (raw: string): void => {
    const trimmed = raw
      .trim()
      .replace(/^["'“‘`]+|["'”’`]+$/gu, "")
      .replace(/[.,;!?。।]+$/u, "")
      .trim();
    if (trimmed.length < 4 || trimmed.length > 80) return;
    if (TRIVIAL_VALUE_STOPWORDS.has(trimmed.toLowerCase())) return;
    if (/^https?:\/\//iu.test(trimmed)) return;
    out.add(trimmed);
  };

  const assignMatch = /(?:\b(?:is|are|was|called|named|set\s+to)\s+|(?::=|[=:])\s*)(.+)$/iu.exec(
    cleaned,
  );
  if (assignMatch?.[1]) {
    const rhs = assignMatch[1].trim();
    const quoted = /^["'“‘`]([^"'”’`]{3,80})["'”’`]/.exec(rhs);
    if (quoted?.[1]) {
      addCandidate(quoted[1]);
    } else {
      const single =
        /^([^\s"'`,;!?()[\]{}]{4,80})(?:\s+(?:for|on|in|at|to|when|if|since|until|because)\b.*)?$/iu.exec(
          rhs,
        );
      if (single?.[1]) {
        addCandidate(single[1]);
      } else if (explicitSecret) {
        const words = rhs.split(/\s+/u).filter((w) => w.length > 0);
        if (words.length >= 1 && words.length <= 3) {
          addCandidate(rhs);
        }
      }
    }
  }

  if (explicitSecret) {
    const direct =
      /\b(?:password|passcode|passphrase|secret|pin|api[- ]?key|access[- ]?key|private[- ]?key|key|token|lock(?:er)?(?:\s+code)?|badge|safe\s+word|code)(?:\s+(?:number|value|id))?\s+(?:["'“‘`]([^"'”’`]{3,80})["'”’`]|([^\s"'`,;!?()[\]{}]{4,80}))/iu.exec(
        cleaned,
      );
    const hit = direct?.[1] ?? direct?.[2];
    if (hit !== undefined && !/^(?:is|are|was|called|named|set)$/iu.test(hit)) {
      addCandidate(hit);
    }
  }

  return [...out].sort((a, b) => b.length - a.length);
}

/**
 * Extracts standalone values that may be scrubbed globally ONLY from facts that explicitly
 * declare a secret/credential/code kind. Non-secret developer facts return `[]`.
 */
export function extractDistinctiveFactTokens(facts: readonly string[]): readonly string[] {
  const out = new Set<string>();
  for (const fact of facts) {
    if (!isExplicitSecretFact(fact)) continue;
    for (const val of extractAssignedFactValues(fact, true)) {
      out.add(val);
    }
  }
  return [...out].sort((a, b) => b.length - a.length);
}

function buildValueRegExp(value: string): RegExp {
  const escaped = escapeRegExp(value).replace(/\s+/gu, "\\s+");
  return new RegExp(`(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`, "giu");
}

function buildForgetMatcherBundle(erasedFacts: readonly string[]): ForgetMatcherBundle {
  const factMatchers: FactForgetMatcher[] = [];
  const explicitSecretValues = new Set<string>();
  const allPhraseVariants = new Set<string>();

  for (const fact of erasedFacts) {
    const seenPhrases = new Set<string>();
    const phraseNeedles: string[] = [];
    const pushPhrase = (candidate: string): void => {
      const words = candidate.split(/\s+/u).filter((w) => w.length > 0);
      if (candidate.length < 8 && words.length < 2) return;
      if (candidate.length < 6) return;
      const key = candidate.toLowerCase();
      if (seenPhrases.has(key)) return;
      seenPhrases.add(key);
      phraseNeedles.push(candidate);
      allPhraseVariants.add(candidate);
    };

    const collapsed = fact.replace(/\s+/gu, " ").trim();
    const base = [collapsed, collapsed.replace(/[.!?。।]+$/u, "").trim()];
    for (const candidate of base) {
      pushPhrase(candidate);
      for (const variant of swapPerspectivePronouns(candidate)) {
        pushPhrase(variant);
      }
    }
    phraseNeedles.sort((a, b) => b.length - a.length);
    const phraseMatchers = phraseNeedles.map((needle) => {
      const escaped = escapeRegExp(needle).replace(/\s+/gu, "\\s+");
      return new RegExp(escaped, "giu");
    });

    const isExplicitSecret = isExplicitSecretFact(fact);
    const values = extractAssignedFactValues(fact, isExplicitSecret);
    if (isExplicitSecret) {
      for (const val of values) explicitSecretValues.add(val);
    }
    const assignedValueMatchers = values.map(buildValueRegExp);

    if (phraseMatchers.length > 0 || assignedValueMatchers.length > 0) {
      factMatchers.push({ phraseMatchers, assignedValueMatchers, isExplicitSecret });
    }
  }

  return {
    facts: factMatchers,
    explicitSecretValues: [...explicitSecretValues].sort((a, b) => b.length - a.length),
    phraseVariants: [...allPhraseVariants].sort((a, b) => b.length - a.length),
  };
}

function activeMatchersForDocument(
  documentText: string,
  bundle: ForgetMatcherBundle,
): readonly RegExp[] {
  const active: RegExp[] = [];
  for (const entry of bundle.facts) {
    let hasPhraseMatch = false;
    for (const re of entry.phraseMatchers) {
      re.lastIndex = 0;
      if (regExpTest(re, documentText)) {
        hasPhraseMatch = true;
        break;
      }
    }
    if (hasPhraseMatch) {
      active.push(...entry.phraseMatchers);
      active.push(...entry.assignedValueMatchers);
    } else if (entry.isExplicitSecret && entry.assignedValueMatchers.length > 0) {
      active.push(...entry.assignedValueMatchers);
    }
  }
  return active;
}

function collectScrubbableText(
  value: unknown,
  insideAllowedTextField = false,
  out: string[] = [],
): string {
  if (typeof value === "string") {
    if (insideAllowedTextField) out.push(value);
    return out.join("\n");
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectScrubbableText(item, insideAllowedTextField, out);
    }
    return out.join("\n");
  }
  if (value !== null && typeof value === "object") {
    for (const key of Object.keys(value)) {
      const child = ownField(value as Record<string, unknown>, key);
      collectScrubbableText(child, SCRUBBABLE_SESSION_TEXT_KEYS.has(key), out);
    }
    return out.join("\n");
  }
  return out.join("\n");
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
    if (m[0].length === 0) re.lastIndex = pos;
    changed = true;
  }
  return changed ? { next: out + text.slice(pos), changed: true } : { next: text, changed: false };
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
): { readonly next: unknown; readonly changed: boolean } {
  if (typeof value === "string") {
    if (!insideAllowedTextField) return { next: value, changed: false };
    return scrubStringWithMatchers(value, matchers);
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const res = scrubSessionJsonValue(item, matchers, insideAllowedTextField);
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
      const allowChildText = SCRUBBABLE_SESSION_TEXT_KEYS.has(key);
      const res = scrubSessionJsonValue(child, matchers, allowChildText);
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
  const matchers = activeMatchersForDocument(historyText, bundle);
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

export async function scrubForgottenFactsFromSessionStoreImpl(
  sessionStorePath: string,
  erasedFacts: readonly string[],
  _query?: string,
  sessionStore?: DurableRunStore,
  activeSessionRecordId?: string,
): Promise<number> {
  const bundle = buildForgetMatcherBundle(erasedFacts);
  if (bundle.facts.length === 0) return 0;

  const { recordFiles, indexFile, searchIndexFile } = collectSessionFiles(sessionStorePath);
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
          false,
        );
        const matchers = activeMatchersForDocument(docText, bundle);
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
      return modified;
    } catch {
      return modified;
    }
  }

  let modified = 0;

  if (sessionStore !== undefined && activeSessionRecordId !== undefined) {
    try {
      const active = await sessionStore.get(activeSessionRecordId);
      if (active !== undefined) {
        const docText = collectScrubbableText(
          { input: active.input, output: active.output },
          false,
        );
        const matchers = activeMatchersForDocument(docText, bundle);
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
      const docText = collectScrubbableText(parsed, false);
      const matchers = activeMatchersForDocument(docText, bundle);
      if (matchers.length === 0) continue;
      const { next, changed } = scrubSessionJsonValue(parsed, matchers, false);
      if (!changed) continue;
      writeAtomic600(file, JSON.stringify(next, null, 2));
      modified += 1;
    } catch {
      // Never corrupt a session file on partial/non-JSON state.
    }
  }

  if (indexFile !== undefined) {
    try {
      const raw = readFileSync(indexFile, "utf8");
      const parsed: unknown = JSON.parse(raw);
      const docText = collectScrubbableText(parsed, false);
      const matchers = activeMatchersForDocument(docText, bundle);
      if (matchers.length > 0) {
        const { next, changed } = scrubSessionJsonValue(parsed, matchers, false);
        if (changed) {
          writeAtomic600(indexFile, JSON.stringify(next, null, 2));
          modified += 1;
        }
      }
    } catch {
      // Best-effort index preview scrub.
    }
  }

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
    bundle.phraseVariants.length > 0 ? bundle.phraseVariants : erasedContents,
    query,
    bundle.explicitSecretValues,
  );
  await scrubForgottenFactsFromSessionStoreImpl(
    sessionStorePath,
    erasedContents,
    query,
    sessionStore,
    activeSessionRecordId,
  );
}
