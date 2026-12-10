#!/usr/bin/env node
// g1-learned-block - the learned-block surface of the G1 entry: what a block may hold, and how it is cut.
//
// RESEARCH: a learned block is a plain-text policy appended to an agent's instructions (prompt-level learning:
// Reflexion's lessons, 2023; GEPA's evolved prompts, 2025). Its only safety property that matters here is
// IDENTITY: the text the loop measures with trial() must be byte-for-byte the text the harness delivers and the
// stage runner hashes. The stage runner cuts a block with Python (str.strip(), then the first 6000 code points,
// then back to the last line end, then strip again). JavaScript differs in two places that would silently break
// identity: String.prototype.length counts UTF-16 units, not code points, and trim() strips U+FEFF but not
// U+001C-U+001F or U+0085. So the cut is ported with Python's exact white-space set and code-point slicing, and a
// block is normalized BEFORE it is tried: anything the adapter could refuse (NUL, controls, lone surrogates) or that
// could name a task (a task-id position, a quoted numeral, or either machine form the stage runner's handle refuses)
// is removed first, which makes the normalized block a fixed point of the stage runner's cut. Idempotence
// (normalize(normalize(x)) === normalize(x)) is the invariant the channel checks.
// Identifier-like tokens are counted, never filtered: the wording rule is a rule of wording, not a filter.
// Pure: no I/O, no environment, no clock.

import { fileURLToPath } from "node:url";

export const G1_LEARNED_BLOCK_PROTOCOL = "omega-g1-learned-block/v1";
export const BLOCK_MAX_CHARS = 6000;
export const BLOCK_HEADER = "## Learned guidance";

// Python's str.isspace() set (str.strip() with no argument strips exactly these).
const PY_SPACE = "\t\n\u000b\u000c\r\u001c\u001d\u001e\u001f \u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000";
const PY_SPACE_SET = new Set(PY_SPACE);
// C0 controls except tab and LF, DEL, C1 controls (NEL included) and the BOM.
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\ufeff]/g;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const HEADER_LINE = /^##\s*learned guidance$/i;
// PY_SPACE inside a regular expression class, and as a class: what Python's \s matches in a str pattern.
const PY_SPACE_CHARS = "\\t\\n\\u000b\\u000c\\r\\u001c-\\u001f \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const PY_SPACE_CLASS = "[" + PY_SPACE_CHARS + "]";
// The places a task id can sit. A task-id position: task_id=<x>; taskId: <x>; task id #<x>; and task <numeral>. The
// marker of a transcript's first line (task_id=<id>;) is one of them. A quoted numeral ("12", '7') is another:
// research's folder check, vendored with the hand-over fake adapter, counts it as one (its QUOTED_NUMERAL pattern).
// The last two are the two machine forms the stage runner's handle refuses when the value is not one of the given
// task ids, written as the handle writes them in Python and removed here whatever the value:
//   - the marker form: task_id=, then any text without ";" or white space, then ";", wherever it starts (a word may be
//     glued before it);
//   - the labelled form: a word boundary, task, one optional "_", "-" or white space, id, then quotes or white space,
//     ":" or "=", white space, an optional quote and a value. The handle matches it ignoring case, and Python's case
//     rules let s match U+017F, k match U+212A and i match U+0130 and U+0131, so the letters are spelled out as those
//     classes. The word boundary is Python's: no letter, number or "_" right before "task" (Python's \w is Unicode
//     letters and numbers and "_", the class [\p{L}\p{N}_]), so a label glued to a word (mytask_id: 9) is not the
//     form and stays. The pattern matches exactly where the handle's matches; one ";" directly after a match goes with
//     it.
// These patterns are Python's, so their ports keep Python's sets: \s is Python's white space, \d is any Unicode
// decimal digit (\p{Nd}) and \w is [\p{L}\p{N}_]. The scrub repeats until nothing changes, with no pass limit: a
// removal can join text into a new match, and each pass that changes the text makes it shorter, so the loop ends.
const MARKER_FORM = new RegExp("task_id=[^;" + PY_SPACE_CHARS + "]*;", "gu");
const LABELLED_FORM = new RegExp("(?<![\\p{L}\\p{N}_])[tT][aA][sS\\u017f][kK\\u212a][_\\-" + PY_SPACE_CHARS + "]?[iI\\u0130\\u0131][dD][\"'" + PY_SPACE_CHARS + "]*[:=]"
  + PY_SPACE_CLASS + "*[\"']?[^" + PY_SPACE_CHARS + "\"',;:=}\\])]+;?", "gu");
const TASK_ID_POSITIONS = [
  /(?<![A-Za-z0-9])task[ \t]*[_-]?[ \t]*id(?![A-Za-z0-9])[ \t]*(?:[=:#][ \t]*)?[^\s;,]*;?/gi,
  /(?<![A-Za-z0-9])task[ \t]*#?[ \t]*\d+/gi,
  new RegExp("([\"'])" + PY_SPACE_CLASS + "*\\p{Nd}+" + PY_SPACE_CLASS + "*\\1", "gu"),
  MARKER_FORM,
  LABELLED_FORM,
];
// Identifier-like shapes (order-like, long digit run, name_name_digits, mail address): counted for development.
const IDENTIFIER_LIKE = [/#W\d{4,}/g, /\b\d{7,}\b/g, /\b[a-z]+(?:_[a-z]+)+_\d{3,}\b/g, /\b[\w.+-]+@[\w-]+\.[\w.]+\b/g];

/** Length in code points, as Python's len() counts a str. */
export function codePointLength(text) {
  let n = 0;
  for (const _ of String(text)) n += 1;
  return n;
}

/** Python's str.strip() with no argument. */
export function pythonStrip(text) {
  const chars = Array.from(String(text));
  let start = 0;
  let end = chars.length;
  while (start < end && PY_SPACE_SET.has(chars[start])) start += 1;
  while (end > start && PY_SPACE_SET.has(chars[end - 1])) end -= 1;
  return chars.slice(start, end).join("");
}

/** The stage runner's cut, ported from the hand-over fake adapter's cut_block with Python semantics. */
export function cutBlock(block) {
  const text = pythonStrip(block);
  const chars = Array.from(text);
  if (chars.length <= BLOCK_MAX_CHARS) return text;
  let cut = chars.slice(0, BLOCK_MAX_CHARS).join("");
  const lineEnd = cut.lastIndexOf("\n");
  if (lineEnd !== -1) cut = cut.slice(0, lineEnd);
  return pythonStrip(cut);
}

/**
 * Removes every task-id position, every quoted numeral and every match of the handle's two machine forms, repeating
 * until nothing changes (a removal can join text into a new one). `removed` counts all of them.
 */
export function scrubTaskIdPositions(text) {
  let out = String(text);
  let removed = 0;
  for (;;) {
    let changed = false;
    for (const pattern of TASK_ID_POSITIONS) {
      out = out.replace(pattern, () => { removed += 1; changed = true; return ""; });
    }
    if (!changed) break;
  }
  return { text: out, removed };
}

/**
 * Where the handle's two machine forms match in a text, for checking them against the handle's own patterns: per form,
 * [offset in code points, matched text]. A labelled match may end in the one ";" it takes along.
 */
export function handleFormMatches(text) {
  const source = String(text ?? "");
  const at = (pattern) => Array.from(source.matchAll(pattern), (m) => [codePointLength(source.slice(0, m.index)), m[0]]);
  return { marker: at(MARKER_FORM), labelled: at(LABELLED_FORM) };
}

function removeUnreadable(text) {
  let controlChars = 0;
  let surrogates = 0;
  const lf = text.replace(/\r\n?/g, "\n");
  const noControls = lf.replace(CONTROL_CHARS, () => { controlChars += 1; return ""; });
  const clean = noControls.replace(LONE_SURROGATE, () => { surrogates += 1; return ""; });
  return { text: clean, controlChars, surrogates };
}

/**
 * Chat content as the entry sends it: LF line ends, nothing unreadable, no task-id position, no quoted numeral and
 * neither machine form. Not cut.
 */
export function scrubChatText(text) {
  return scrubTaskIdPositions(removeUnreadable(String(text ?? "")).text).text;
}

/**
 * The block as it will be tried, shipped and delivered. Returns what each step removed, so nothing is lost silently.
 * A non-string is the empty block.
 */
export function normalizeBlock(raw) {
  const dropped = { controlChars: 0, surrogates: 0, headerLines: 0, idPositions: 0, cutCodePoints: 0 };
  if (typeof raw !== "string") return { block: "", dropped };
  const readable = removeUnreadable(raw);
  dropped.controlChars = readable.controlChars;
  dropped.surrogates = readable.surrogates;
  let text = readable.text;
  // Header removal, scrub and cut repeat until the text is a fixed point of all three: a scrub can join text into a
  // header line, and a cut without a line end can expose a task-id position at the new end. Each step only removes
  // text, so a pass that changes anything makes the text shorter, and the loop ends.
  for (;;) {
    const lines = text.split("\n").filter((line) => {
      const header = HEADER_LINE.test(pythonStrip(line));
      if (header) dropped.headerLines += 1;
      return !header;
    });
    const scrubbed = scrubTaskIdPositions(lines.join("\n"));
    dropped.idPositions += scrubbed.removed;
    const before = codePointLength(pythonStrip(scrubbed.text));
    const cut = cutBlock(scrubbed.text);
    dropped.cutCodePoints += before - codePointLength(cut);
    if (cut === text) break;
    text = cut;
  }
  return { block: text, dropped };
}

/** True when the text is a block this surface could ship unchanged. */
export function isNormalizedBlock(text) {
  return typeof text === "string" && normalizeBlock(text).block === text;
}

/** Identifier-like substrings in order of position (development count only; nothing is removed). */
export function identifierLikeMatches(text) {
  const found = [];
  const source = String(text ?? "");
  IDENTIFIER_LIKE.forEach((pattern, order) => {
    pattern.lastIndex = 0;
    for (let m = pattern.exec(source); m; m = pattern.exec(source)) found.push({ index: m.index, order, value: m[0] });
  });
  return found.sort((a, b) => a.index - b.index || a.order - b.order).map((f) => f.value);
}

export function countIdentifierLike(text) {
  return identifierLikeMatches(text).length;
}

export function runG1LearnedBlockSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, condition) => { if (condition) pass += 1; else { fail += 1; console.error("[g1-learned-block] FAIL " + name); } };
  const bee = "\u{1F41D}";
  ok("code points, not UTF-16 units", codePointLength(bee) === 1 && bee.length === 2);
  ok("Python strip removes U+001C and U+0085", pythonStrip("\u001c x \u0085") === "x");
  ok("Python strip keeps U+FEFF", pythonStrip("\ufeffx") === "\ufeffx");
  ok("cut at the cap", cutBlock("a".repeat(6001)) === "a".repeat(6000));
  ok("cut at the last line end", cutBlock("x".repeat(3000) + "\n" + "y".repeat(3001)) === "x".repeat(3000));
  ok("astral characters count once", cutBlock(bee.repeat(6000)) === bee.repeat(6000));
  ok("CRLF becomes LF", normalizeBlock("a\r\nb").block === "a\nb");
  ok("NUL and lone surrogates removed", normalizeBlock("a\u0000b\ud800c").block === "abc");
  ok("header line removed", normalizeBlock(BLOCK_HEADER + "\n- r").block === "- r");
  ok("marker scrubbed", normalizeBlock("- r task_id=x; s").block === "- r  s");
  ok("scrub repeats until stable", scrubTaskIdPositions("task task 5id=z;").text === "");
  ok("quoted numerals removed", scrubTaskIdPositions("say \"12\" and '7' but \"x7\"").text === "say  and  but \"x7\"");
  ok("the quoted-numeral class is Python's white space", Array.from(PY_SPACE).every((ch) => new RegExp("^" + PY_SPACE_CLASS + "$", "u").test(ch)));
  ok("the marker form is removed with a word glued before it", scrubTaskIdPositions("see mytask_id=5; ok").text === "see my ok");
  ok("the labelled form follows Python's case and space rules", scrubTaskIdPositions("taſk　id: 3 keep").text === " keep");
  ok("no pass limit", (() => { let t = "'5'"; for (let k = 0; k < 20; k += 1) { const q = k % 2 ? "'" : "\""; t = q + "1" + t + "2" + q; } return scrubTaskIdPositions(t).text === ""; })());
  ok("taskid5 is not a task form", scrubTaskIdPositions("taskid5").text === "taskid5");
  ok("the labelled form keeps the word boundary before task", scrubTaskIdPositions("mytaſk_id: 9").text === "mytaſk_id: 9" && scrubTaskIdPositions("-taſk_id: 9").text === "-"
    && scrubTaskIdPositions("mytask_id: 9").text === "mytask_id: 9");
  ok("normalize is idempotent", isNormalizedBlock(normalizeBlock(" \u3000- a\r\n\u0085" + bee.repeat(7000)).block));
  ok("a normalized block is a fixed point of the cut", (() => { const b = normalizeBlock("q".repeat(5992) + " task idx tail").block; return cutBlock(b) === b && b === "q".repeat(5992); })());
  ok("identifier-like tokens counted, not removed", countIdentifierLike("- #W1234567") === 1 && normalizeBlock("- #W1234567").block === "- #W1234567");
  ok("non-string is the empty block", normalizeBlock(undefined).block === "");
  console.log("[g1-learned-block-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runG1LearnedBlockSelftest() ? 0 : 1;
}
