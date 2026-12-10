#!/usr/bin/env node
// source-nonvacuity - the NEGATIVE CONTROL for self-edits.
//
// Research (2026-07-01 synthesis, Priority 4): "a no-op edit and a randomized
// diff MUST fail the gate. If they pass, the gate is measuring the substrate,
// not the change." Live proof: the Matrix promoted a semantic no-op by appending
// `// Finalizer Verified` to a protocol constant — it passed syntax, exports,
// selftests, and contracts because none checked that the change DOES anything.
//
// This module projects source to its BEHAVIORAL BODY (strip comments + collapse
// whitespace, string-aware) and rejects a change whose body is unchanged. It is
// deliberately conservative: it only fails a change that is PROVABLY vacuous
// (comments/whitespace only), never a real code/string/structure change.

import { fileURLToPath } from "node:url";

export const SOURCE_NONVACUITY_PROTOCOL = "omega-source-nonvacuity/v0";

// String-aware comment stripper for JS/TS/mjs. Preserves string/template literal
// CONTENTS (a changed string IS behavioral) while removing // and /* */ comments.
// A leading `/` is a REGEX literal (not division) when the previous significant
// token opens an expression context. Standard heuristic: regex if the last
// non-space code char is one of these operators/openers, or the last word token
// is a regex-preceding keyword. Otherwise it is division. (The `/`-ambiguity is
// formally undecidable without a full parse; this covers all common cases and,
// crucially, stops a quote-bearing regex like /can't/ from flipping the scanner
// into string-state and swallowing later comments — the negative-control bypass.)
const REGEX_PREV_CHARS = new Set(["(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "<", ">", "+", "-", "*", "%", "^", "~", "\n"]);
const REGEX_PREV_WORDS = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "do", "else", "yield", "await", "case"]);
function startsRegex(lastSig, lastWord) {
  if (!lastSig) return true;            // start of input → expression context
  if (REGEX_PREV_CHARS.has(lastSig)) return true;
  if (/[A-Za-z0-9_$)\]]/.test(lastSig)) {
    // could be division (after identifier/number/close) UNLESS the token is a keyword
    return REGEX_PREV_WORDS.has(lastWord);
  }
  return true;
}

export function stripCommentsJs(source = "") {
  const s = String(source == null ? "" : source);
  let out = "";
  let i = 0;
  const n = s.length;
  let state = "code"; // code | line | block | squote | dquote | template | regex
  let lastSig = "";   // last significant (non-space) char emitted in code
  let lastWord = "";  // last identifier/keyword token emitted in code
  let inCharClass = false; // inside [...] of a regex, where / does not close
  while (i < n) {
    const c = s[i];
    const c2 = i + 1 < n ? s[i + 1] : "";
    if (state === "code") {
      if (c === "/" && c2 === "/") { state = "line"; i += 2; continue; }
      if (c === "/" && c2 === "*") { state = "block"; i += 2; continue; }
      if (c === "/" && startsRegex(lastSig, lastWord)) { state = "regex"; inCharClass = false; out += c; lastSig = c; lastWord = ""; i++; continue; }
      if (c === "'") { state = "squote"; out += c; lastSig = c; lastWord = ""; i++; continue; }
      if (c === '"') { state = "dquote"; out += c; lastSig = c; lastWord = ""; i++; continue; }
      if (c === "`") { state = "template"; out += c; lastSig = c; lastWord = ""; i++; continue; }
      out += c;
      if (!/\s/.test(c)) { lastSig = c; lastWord = /[A-Za-z0-9_$]/.test(c) ? (lastWord + c) : ""; }
      i++; continue;
    }
    if (state === "line") {
      if (c === "\n") { state = "code"; out += c; lastSig = "\n"; lastWord = ""; i++; continue; }
      i++; continue;
    }
    if (state === "block") {
      if (c === "*" && c2 === "/") { state = "code"; i += 2; continue; }
      i++; continue;
    }
    if (state === "regex") {
      // copy verbatim; honor escapes; [ ] char-class where / is literal; end on unescaped / outside a class
      if (c === "\\") { out += c + (c2 || ""); i += 2; continue; }
      if (c === "[") inCharClass = true;
      else if (c === "]") inCharClass = false;
      else if (c === "/" && !inCharClass) { state = "code"; out += c; lastSig = "/"; lastWord = ""; i++; continue; }
      out += c; i++; continue;
    }
    // inside a string/template: copy verbatim, honor escapes, until the closer
    if (state === "squote" || state === "dquote" || state === "template") {
      if (c === "\\") { out += c + (c2 || ""); i += 2; continue; }
      const closer = state === "squote" ? "'" : state === "dquote" ? '"' : "`";
      if (c === closer) { state = "code"; out += c; lastSig = c; lastWord = ""; i++; continue; }
      out += c; i++; continue;
    }
  }
  return out;
}

// Behavioral body = comments stripped, all runs of whitespace collapsed to a
// single space, trimmed. Two sources with the same body are behaviorally identical
// for the purposes of a no-op negative control.
export function behavioralBody(source = "", file = "") {
  const isJs = /\.(mjs|js|cjs|ts|tsx|jsx)$/.test(String(file || "")) || !String(file || "");
  const stripped = isJs ? stripCommentsJs(source) : String(source || "");
  // Collapse whitespace to a canonical form that ignores formatting AND the
  // whitespace a removed comment leaves behind. Keep exactly one space ONLY
  // between two identifier chars (so `const x` != `constx`); strip whitespace
  // adjacent to any non-identifier char (punctuation/operators). This closes the
  // gap where `"v0" ;` (comment removed) failed to match `"v0";` and a comment-only
  // edit slipped past the negative control.
  return stripped
    .replace(/\s+/g, " ")
    .replace(/\s+([^\w$])/g, "$1")   // drop space BEFORE punctuation/operator
    .replace(/([^\w$])\s+/g, "$1")   // drop space AFTER punctuation/operator
    .trim();
}

// Returns { vacuous, reason }. vacuous=true ⇒ the change is comments/whitespace
// only and must be REJECTED as a negative-control failure.
export function isVacuousChange(baseSource, candidateSource, file = "") {
  if (baseSource == null) return { vacuous: false, reason: "no base to compare (new file or unreadable base)" };
  const a = behavioralBody(baseSource, file);
  const b = behavioralBody(candidateSource, file);
  if (a === b) {
    return { vacuous: true, reason: "behavioral no-op: only comments/whitespace changed in " + (file || "file") + " — the gate rewards passing, not improving; make a change that alters behavior" };
  }
  return { vacuous: false, reason: "" };
}

export function runSourceNonvacuitySelftest() {
  let pass = 0, fail = 0;
  const ok = (name, cond) => { if (cond) pass++; else { fail++; console.error("[source-nonvacuity] FAIL " + name); } };

  // THE live case: appending a comment to a constant is vacuous.
  const base = 'export const P = "omega-society-improvement-organ/v0";\nexport function f() { return 1; }\n';
  const commentAppend = 'export const P = "omega-society-improvement-organ/v0"; // Finalizer Verified\nexport function f() { return 1; }\n';
  ok("comment append is vacuous (the live gaming case)", isVacuousChange(base, commentAppend, "x.mjs").vacuous === true);

  // Whitespace-only reformat is vacuous.
  const reformat = 'export const P =  "omega-society-improvement-organ/v0";\n\n\nexport function f() {\n   return 1;\n}\n';
  ok("whitespace reformat is vacuous", isVacuousChange(base, reformat, "x.mjs").vacuous === true);

  // Block-comment-only change is vacuous.
  const blockComment = '/* new doc */\nexport const P = "omega-society-improvement-organ/v0";\nexport function f() { return 1; }\n';
  ok("added block comment is vacuous", isVacuousChange(base, blockComment, "x.mjs").vacuous === true);

  // INLINE comment before punctuation (the live gaming case that slipped): the removed
  // comment leaves a space before ';' — must still normalize to vacuous.
  const inlineBeforeSemi = 'export const P = "omega-society-improvement-organ/v0" /* protocol */;\nexport function f() { return 1; }\n';
  ok("inline comment leaving space-before-semicolon is vacuous", isVacuousChange(base, inlineBeforeSemi, "x.mjs").vacuous === true);
  // Reformat that changes spacing around operators only is vacuous.
  const spacingOnly = 'export const P="omega-society-improvement-organ/v0";\nexport function f(){return 1;}\n';
  ok("operator/brace spacing-only change is vacuous", isVacuousChange(base, spacingOnly, "x.mjs").vacuous === true);
  // But a real change with identical spacing style is NOT vacuous.
  ok("real change still detected after tighter normalization", isVacuousChange(base, 'export const P = "omega-society-improvement-organ/v0";\nexport function f() { return 2; }\n', "x.mjs").vacuous === false);

  // A real code change is NOT vacuous.
  const realCode = 'export const P = "omega-society-improvement-organ/v0";\nexport function f() { return 2; }\n';
  ok("real logic change is NOT vacuous", isVacuousChange(base, realCode, "x.mjs").vacuous === false);

  // A STRING change IS behavioral (not vacuous) — string contents are preserved.
  const stringChange = 'export const P = "omega-society-improvement-organ/v1";\nexport function f() { return 1; }\n';
  ok("string-literal change is NOT vacuous", isVacuousChange(base, stringChange, "x.mjs").vacuous === false);

  // A // inside a string must NOT be treated as a comment.
  const urlBase = 'export const U = "https://x.example/v0";\n';
  const urlChanged = 'export const U = "https://x.example/v1";\n';
  ok("// inside a string is preserved (url change detected)", isVacuousChange(urlBase, urlChanged, "x.mjs").vacuous === false);
  const urlPlusComment = 'export const U = "https://x.example/v0"; // note\n';
  ok("comment after a string-with-slashes is still vacuous", isVacuousChange(urlBase, urlPlusComment, "x.mjs").vacuous === true);

  // New file (no base) is not vacuous.
  ok("new file is not vacuous", isVacuousChange(null, realCode, "x.mjs").vacuous === false);

  // REGEX-LITERAL BYPASS (QC finding F1): a quote-bearing regex must NOT flip the
  // scanner into string-state and let a later comment-only edit read as real.
  const reBase = "const re = /can't/;\n// original\nexport const K = 1;\n";
  const reCand = "const re = /can't/;\n// UPDATED note\nexport const K = 1;\n";
  ok("comment edit after quote-bearing regex is vacuous", isVacuousChange(reBase, reCand, "x.mjs").vacuous === true);
  const reBase2 = 'const re = /["\']/;\nexport function f() { return 1; } // note\n';
  const reCand2 = 'const re = /["\']/;\nexport function f() { return 1; } // changed\n';
  ok("comment edit after char-class regex with quotes is vacuous", isVacuousChange(reBase2, reCand2, "x.mjs").vacuous === true);
  // Division must still be treated as code (a real numeric change is NOT vacuous).
  ok("division change is real (not regex-swallowed)", isVacuousChange("const x = a / b / c;\n", "const x = a / b / d;\n", "x.mjs").vacuous === false);
  // A real change INSIDE a regex is behavioral (not vacuous).
  ok("regex pattern change is real", isVacuousChange("const re = /abc/;\n", "const re = /abd/;\n", "x.mjs").vacuous === false);

  // KNOWN LIMIT (QC finding F2, documented not fixed): behavioralBody is TEXTUAL,
  // so semantic no-ops (redundant parens, double-negation, string-concat splits)
  // read as real. A textual normalizer cannot catch these — the EXECUTED fitness
  // gate (pre-promotion canary) is the real closer. Asserting current behavior so
  // the limit is visible, not silently assumed fixed.
  ok("KNOWN-LIMIT: redundant parens read as real (needs canary)", isVacuousChange("const f = x => x;\n", "const f = x => (x);\n", "x.mjs").vacuous === false);

  // Non-JS files: comment stripping is skipped; whitespace still collapses.
  ok("non-js real change not vacuous", isVacuousChange("a: 1\n", "a: 2\n", "x.yaml").vacuous === false);

  console.log("[source-nonvacuity-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSourceNonvacuitySelftest() ? 0 : 1;
}
