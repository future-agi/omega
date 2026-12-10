/**
 * @module gates/prose
 *
 * The style lint of spec 5.1 (A4.10 `prose`, packet G5). In reader-visible prose (fences, HTML
 * comments, inline code and link destinations are not prose):
 *
 *   banned-word         a marketing word from spec 5.1 ("powerful", "seamless", "blazing", "simply",
 *                       "just", "easy", and their -ly forms). Key: the word.
 *   ai-tell             a stock phrase of generated text ("delve", "it's worth noting", ...). Key: the phrase.
 *   exclamation         an exclamation mark ending a sentence. Callout markers (`[!NOTE]`), images
 *                       (`![`), `!=` and quoted text (`"Looks good to me!"`) are not exclamations.
 *   emoji               an emoji. Key: the character.
 *   sentence-too-long   a sentence over 40 words.
 *   paragraph-too-long  a paragraph or list item over 90 words.
 *
 * Both word lists live in `prose-rules.json` beside this module. Matching is case-insensitive on
 * whole words; a hyphenated compound (`just-in-time`) is not the banned word.
 *
 * What counts. A paragraph is a run of prose lines between blank lines; each list item starts its
 * own unit, and blockquote markers are removed first, so a callout body is linted too. Headings and
 * table rows are checked for words, phrases, emoji and exclamations, never for length. Inline code
 * counts as one word, a link as its text. `<details><summary>Source</summary>` blocks (citations,
 * spec 5.2) and a YAML front matter block (a skill's metadata) are skipped. Sentences end at `.`,
 * `?` or `!` followed by a space and a character that is not a lower-case letter; "e.g.", "i.e.",
 * "etc." and "vs." do not end one.
 *
 * Spec 5.1 also says the lint "warns at 30" words. This runner has one warning level, and every
 * warning fails `--release` (A4 rule 8), so a 30-word notice would block releases the spec allows.
 * Only the 40-word limit is reported.
 *
 * Exempt: generated pages, and `contributing/*` pages (CONTRIBUTING, ARCHITECTURE, SECURITY, the
 * ADRs; spec 3.10 keeps them as they are). Severity: every finding is a warning; `--release` fails
 * on it (A4 rule 8). None of them goes into baseline.json.
 */

import { insideDetails, proseLines, stripInlineCode, stripLinkTargets, escapeRegExp } from "./_page.mjs";
import { frontMatterEnd, isContributing } from "./_page-includes.mjs";
import { readGateJson } from "./_gate-data.mjs";

export const SENTENCE_MAX_WORDS = 40;
export const PARAGRAPH_MAX_WORDS = 90;
export const RULES_FILE = "prose-rules.json";

const WARN = { severity: "warning" };
const CALLOUT = /^\s*\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/i;
const LIST_ITEM = /^\s*(?:[-*+]|\d{1,9}[.)])\s+/;
const TAG = /<\/?[a-zA-Z][^>]*>/g;
const EMOJI = /\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F/gu;
const EXCLAMATION = /[\p{L}\p{N})*_]!(?=\s|$|[)\]*_])/gu;
const ABBREVIATIONS = /\b(e\.g|i\.e|etc|vs|cf|approx)\./gi;

/** A whole-word, case-insensitive matcher for each entry of a list. */
export function wordMatchers(list) {
  return (list ?? []).map((entry) => {
    const source = escapeRegExp(String(entry).toLowerCase()).replace(/'/g, "['’]").replace(/ +/g, "\\s+");
    return [String(entry).toLowerCase(), new RegExp(`(?<![\\w-])${source}(?![\\w-])`, "giu")];
  });
}

/** 1 for each line of a `<details><summary>Source</summary>` block. */
function sourceBlocks(page) {
  const details = insideDetails(page);
  const out = new Uint8Array(page.lines.length);
  let inSource = false;
  page.lines.forEach((line, index) => {
    if (!details[index]) {
      inSource = false;
      return;
    }
    if (/<details\b/i.test(line)) inSource = /<summary>\s*Source\s*<\/summary>/i.test(line + (page.lines[index + 1] ?? ""));
    if (inSource) out[index] = 1;
  });
  return out;
}

/**
 * The page's prose units: `{ kind: "paragraph" | "item" | "heading" | "table", lines: [{ index, text }] }`,
 * `text` with blockquote and list markers removed.
 */
export function proseUnits(page) {
  const prose = proseLines(page);
  const source = sourceBlocks(page);
  const header = frontMatterEnd(page);
  const out = [];
  let current = null;
  const flush = () => {
    if (current && current.lines.length > 0) out.push(current);
    current = null;
  };
  prose.forEach((raw, index) => {
    if (raw === null || source[index] || index <= header) return flush();
    let line = raw;
    while (/^\s{0,3}>\s?/.test(line)) line = line.replace(/^\s{0,3}>\s?/, "");
    if (CALLOUT.test(line)) {
      flush();
      line = line.replace(CALLOUT, "");
    }
    if (line.trim() === "" || /^\s{0,3}\[[^\]]+\]:\s/.test(line) || /^\s{0,3}(?:[-*_]\s*){3,}$/.test(line)) return flush();
    if (/^\s{0,3}#{1,6}\s/.test(line) || /^\s*\|/.test(line)) {
      flush();
      out.push({ kind: /^\s*\|/.test(line) ? "table" : "heading", lines: [{ index, text: line.replace(/^\s{0,3}#{1,6}\s+/, "") }] });
      return;
    }
    const item = LIST_ITEM.exec(line);
    if (item) {
      flush();
      current = { kind: "item", lines: [] };
      line = line.slice(item[0].length);
    }
    if (line.replace(TAG, " ").trim() === "") return flush();
    current ??= { kind: "paragraph", lines: [] };
    current.lines.push({ index, text: line });
  });
  flush();
  return out;
}

/** Text for word and phrase matching: no inline code, no link targets, no tags. */
function matchText(text) {
  return stripInlineCode(stripLinkTargets(text)).replace(TAG, (tag) => " ".repeat(tag.length));
}

/** Text for counting: inline code as one word, links as their text, tags removed. */
function countText(text) {
  return stripLinkTargets(text)
    .replace(/(`+)(.+?)\1(?!`)/g, " code ")
    .replace(TAG, " ")
    .replace(/!?\[([^\]]*)\]/g, "$1")
    .replace(/[*_~]+/g, "");
}

export function countWords(text) {
  return text.split(/\s+/).filter((token) => /[\p{L}\p{N}]/u.test(token)).length;
}

/** Sentences of a unit: `{ text, index }` with `index` the line the sentence starts on. */
export function sentences(unit) {
  const parts = unit.lines.map((line) => countText(line.text).replace(ABBREVIATIONS, (match) => match.replace(/\./g, "")).trim());
  const starts = [];
  let joined = "";
  parts.forEach((part, position) => {
    starts.push(joined.length);
    joined += (position > 0 ? " " : "") + part;
  });
  const lineAt = (offset) => unit.lines[Math.max(0, starts.findLastIndex((start) => start <= offset))].index;
  const out = [];
  let begin = 0;
  for (const match of joined.matchAll(/[.!?]["'”’)\]]*\s+(?=[^\sa-z])/g)) {
    const end = match.index + match[0].length;
    out.push({ text: joined.slice(begin, end).trim(), index: lineAt(begin) });
    begin = end;
  }
  if (joined.slice(begin).trim()) out.push({ text: joined.slice(begin).trim(), index: lineAt(begin) });
  return out;
}

const opening = (text) => text.split(/\s+/).filter(Boolean).slice(0, 6).join(" ");

export const gate = {
  name: "prose",
  description: "spec 5.1 style: no marketing words, AI-tell phrases, exclamations or emoji; sentences <= 40 words, paragraphs <= 90",
  check(context, report) {
    const rules = readGateJson(context.root, RULES_FILE);
    if (rules.error) {
      report(rules.file, 0, "prose-rules-unreadable", rules.error, { key: RULES_FILE });
      return;
    }
    const banned = wordMatchers(rules.data?.bannedWords);
    const tells = wordMatchers(rules.data?.aiTells);
    for (const page of context.pages) {
      if (page.generated || isContributing(page)) continue;
      for (const unit of proseUnits(page)) {
        for (const { index, text } of unit.lines) {
          const visible = matchText(text);
          for (const [word, pattern] of banned) {
            for (const match of visible.matchAll(pattern)) {
              report(page.file, index, "banned-word", `"${match[0]}" is a marketing word (spec 5.1): state the fact it stands for, or cut it`, { key: word, ...WARN });
            }
          }
          for (const [phrase, pattern] of tells) {
            for (const match of visible.matchAll(pattern)) {
              report(page.file, index, "ai-tell", `"${match[0]}" is a stock phrase: say the specific thing plainly (spec 5.1)`, { key: phrase, ...WARN });
            }
          }
          for (const match of visible.matchAll(EMOJI)) {
            report(page.file, index, "emoji", `emoji ${match[0]} in prose (spec 5.1: no emoji)`, { key: match[0], ...WARN });
          }
          for (const _match of visible.matchAll(EXCLAMATION)) {
            report(page.file, index, "exclamation", "exclamation mark in prose (spec 5.1: none); end the sentence with a full stop", { key: "!", ...WARN });
          }
        }
        if (unit.kind !== "paragraph" && unit.kind !== "item") continue;
        for (const sentence of sentences(unit)) {
          const words = countWords(sentence.text);
          if (words <= SENTENCE_MAX_WORDS) continue;
          report(page.file, sentence.index, "sentence-too-long", `a ${words}-word sentence (limit ${SENTENCE_MAX_WORDS}, spec 5.1): split it, or move a list of parallel items into a list`, {
            key: opening(sentence.text),
            ...WARN
          });
        }
        const total = countWords(unit.lines.map((line) => countText(line.text)).join(" "));
        if (total > PARAGRAPH_MAX_WORDS) {
          report(page.file, unit.lines[0].index, "paragraph-too-long", `a ${total}-word ${unit.kind === "item" ? "list item" : "paragraph"} (limit ${PARAGRAPH_MAX_WORDS}, spec 5.1): one idea per paragraph`, {
            key: opening(countText(unit.lines[0].text)),
            ...WARN
          });
        }
      }
    }
  }
};
