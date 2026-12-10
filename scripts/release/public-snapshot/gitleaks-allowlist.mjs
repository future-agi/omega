#!/usr/bin/env node
// Writes `.gitleaks.toml`: gitleaks' default rules, plus an allowlist of reviewed synthetic values.
//
// Each allowlisted value is matched exactly (an anchored, escaped regex on the secret), so a real
// credential is still reported even when it sits in the same file or under the same rule as a
// fixture. A value is allowlisted only when a reviewer recorded a "synthetic" verdict for its
// fingerprint; one unreviewed finding makes the whole run fail, so nothing is waved through.
//
//   gitleaks dir -f json -r - <clean export of the tree> \
//     | node scripts/release/public-snapshot/gitleaks-allowlist.mjs --decisions review.json --out .gitleaks.toml
//
// `review.json` is `{ "<fp12>": { "verdict": "synthetic", "reason": "..." } }`, keyed by the
// 12-hex fingerprints that secret-findings.mjs prints; it never holds a value. `--previous
// .gitleaks.toml` carries the verdicts already recorded in the file forward.
//
//   node scripts/release/public-snapshot/gitleaks-allowlist.mjs --check .gitleaks.toml
//
// checks that a config holds reviewed exact values and nothing broader (see lintConfig). The check
// reads the file twice, line by line and with a real TOML parser (Python 3.11+ `tomllib`, see
// toml-read.mjs), and both readings must agree, so it needs `python3`; without it the check fails.

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { fingerprint } from "./secret-findings.mjs";
import { readToml } from "./toml-read.mjs";

const HEADER = `# Secret scanning for this repository (gitleaks 8.30 or later).
#
# The default gitleaks rules apply. The allowlist below names synthetic values only: test
# fixtures, vendor documentation examples (such as AWS's published SigV4 test suite) and
# documentation placeholders. Each was reviewed in its file and judged not to be a credential.
# Each entry matches one exact value, so a real secret is still reported, even in the same file.
#
# A new finding is never added here by hand. Review it, record the verdict, and regenerate the
# file with scripts/release/public-snapshot/gitleaks-allowlist.mjs.

[extend]
useDefault = true
`;

// Where a credential shape starts. The first character of the value, and of every one of these
// inside it, is written as a hex escape: the pattern still matches the value exactly, but the config
// file never contains the shape itself, so no scanner (gitleaks, trufflehog or the publish gate)
// reports the allowlist as a finding.
const SHAPE_STARTS = [
  "AKIA", "AKID", "ASIA", "AIza", "eyJ", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "glpat-",
  "xoxa-", "xoxb-", "xoxp-", "xoxr-", "xoxs-", "sk-", "whsec_", "-----BEGIN", "@",
];
const METACHARACTERS = new Set(["\\", "^", "$", ".", "*", "+", "?", "(", ")", "[", "]", "{", "}", "|", "/"]);
const CONTROL = new Map([["\n", "\\n"], ["\r", "\\r"], ["\t", "\\t"]]);
// Never written raw. A single quote could end the TOML literal string the pattern sits in (`'''`),
// and so add a second pattern to the list; TOML refuses other control characters in a string. Both
// are written as a hex escape instead, and unescapeRegex refuses either one raw.
const NEVER_RAW = /['\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

// `\xHH` is read the same way by RE2 (gitleaks) and by JavaScript, so tests can check the pattern.
function hexEscape(character) {
  const code = character.codePointAt(0);
  if (code > 0xff) return METACHARACTERS.has(character) ? `\\${character}` : character;
  return `\\x${code.toString(16).padStart(2, "0")}`;
}

export function escapeRegex(value) {
  const text = String(value);
  let out = "";
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (index === 0 || SHAPE_STARTS.some((start) => text.startsWith(start, index))) out += hexEscape(character);
    else if (CONTROL.has(character)) out += CONTROL.get(character);
    else if (NEVER_RAW.test(character)) out += hexEscape(character);
    else if (METACHARACTERS.has(character)) out += `\\${character}`;
    else out += character;
  }
  return out;
}

export function collectValues(report, decisions) {
  if (!Array.isArray(report)) throw new Error("gitleaks report must be a JSON array");
  const byValue = new Map();
  const unreviewed = new Map();
  for (const item of report) {
    const secret = String(item.Secret ?? "");
    if (secret === "") throw new Error(`a finding in ${String(item.File)} has an empty secret; run gitleaks without --redact`);
    const fp12 = fingerprint(secret);
    const decision = decisions[fp12];
    const where = `${String(item.File)}:${String(item.StartLine)}`;
    if (!decision || decision.verdict !== "synthetic") {
      const entry = unreviewed.get(fp12) ?? { fp12, rule: String(item.RuleID), locations: [] };
      entry.locations.push(where);
      unreviewed.set(fp12, entry);
      continue;
    }
    if (typeof decision.reason !== "string" || decision.reason.trim() === "") {
      throw new Error(`decision for ${fp12} has no reason`);
    }
    const entry = byValue.get(fp12) ?? { fp12, secret, reason: decision.reason.trim(), rules: new Set(), locations: new Set() };
    entry.rules.add(String(item.RuleID));
    entry.locations.add(where);
    byValue.set(fp12, entry);
  }
  return {
    values: [...byValue.values()].sort((a, b) => [...a.locations][0].localeCompare([...b.locations][0]) || a.fp12.localeCompare(b.fp12)),
    unreviewed: [...unreviewed.values()].sort((a, b) => a.fp12.localeCompare(b.fp12)),
  };
}

const DESCRIPTION = "Reviewed synthetic values (exact match on the secret)";
const PREAMBLE = ["[[allowlists]]", `description = "${DESCRIPTION}"`, 'regexTarget = "secret"', "regexes = ["];

// The whole file, for entries already shaped as { fp12, rules, reason, shown, secret }.
function renderEntries(entries) {
  if (entries.length === 0) return HEADER;
  const lines = [HEADER, ...PREAMBLE];
  for (const entry of entries) {
    lines.push(`  # ${entry.fp12} ${entry.rules}: ${entry.reason} (${entry.shown})`);
    lines.push(`  '''^${escapeRegex(entry.secret)}$''',`);
  }
  lines.push("]", "");
  return lines.join("\n");
}

export function renderToml(values) {
  return renderEntries(values.map((entry) => {
    // Files only: line numbers drift with every edit, and a stale one would mislead a reviewer.
    const files = [...new Set([...entry.locations].map((where) => where.replace(/:\d+$/, "")))].sort();
    const shown = files.slice(0, 2).join(", ") + (files.length > 2 ? `, +${files.length - 2} more` : "");
    return { fp12: entry.fp12, rules: [...entry.rules].sort().join(","), reason: entry.reason, shown, secret: entry.secret };
  }));
}

// The inverse of escapeRegex. Anything that is not one exact value (an unescaped metacharacter, an
// escape escapeRegex never writes, a raw single quote or control character, an empty value) throws,
// so a broad pattern cannot pass as one, and no entry can end its TOML string early.
export function unescapeRegex(body) {
  const controls = new Map([...CONTROL].map(([character, escaped]) => [escaped[1], character]));
  let value = "";
  for (let index = 0; index < body.length; index += 1) {
    const character = body[index];
    if (character !== "\\") {
      if (character === "'") throw new Error("a raw single quote: it could end the TOML string and add a second pattern");
      if (NEVER_RAW.test(character) || CONTROL.has(character)) {
        throw new Error(`a raw control character U+${character.codePointAt(0).toString(16).padStart(4, "0")}: not what this generator writes`);
      }
      if (METACHARACTERS.has(character)) throw new Error(`unescaped ${JSON.stringify(character)}: not an exact value`);
      value += character;
      continue;
    }
    const next = body[index + 1];
    const hex = body.slice(index + 2, index + 4);
    if (next === "x" && /^[0-9a-f]{2}$/.test(hex)) {
      value += String.fromCharCode(Number.parseInt(hex, 16));
      index += 3;
    } else if (controls.has(next)) {
      value += controls.get(next);
      index += 1;
    } else if (METACHARACTERS.has(next)) {
      value += next;
      index += 1;
    } else {
      throw new Error(`the escape \\${next ?? ""} is not one this generator writes`);
    }
  }
  if (value === "") throw new Error("empty value");
  return value;
}

function hasExactlyKeys(object, keys) {
  return object !== null && typeof object === "object" && !Array.isArray(object)
    && JSON.stringify(Object.keys(object).sort()) === JSON.stringify([...keys].sort());
}

// What a TOML parser reads must be what the entries say: the default rules on and nothing else at
// the top level, one allowlist with the generator's three keys, and exactly one pattern per entry,
// each the entry's anchored exact value. Problems name positions and counts, never a value.
export function checkParsedConfig(document, secrets) {
  const keys = secrets.length > 0 ? ["extend", "allowlists"] : ["extend"];
  if (!hasExactlyKeys(document, keys)) {
    const found = document && typeof document === "object" ? Object.keys(document).sort() : [];
    return [`a TOML parser reads the top-level keys ${JSON.stringify(found)}, not ${JSON.stringify(keys.sort())}`];
  }
  const problems = [];
  if (!hasExactlyKeys(document.extend, ["useDefault"]) || document.extend.useDefault !== true) {
    problems.push("a TOML parser reads an [extend] table other than useDefault = true");
  }
  if (secrets.length === 0) return problems;
  const lists = document.allowlists;
  if (!Array.isArray(lists) || lists.length !== 1) {
    return [...problems, `a TOML parser reads ${Array.isArray(lists) ? lists.length : "no"} allowlist(s), not 1`];
  }
  const [list] = lists;
  if (!hasExactlyKeys(list, ["description", "regexTarget", "regexes"]) || list.description !== DESCRIPTION
    || list.regexTarget !== "secret" || !Array.isArray(list.regexes)) {
    return [...problems, "a TOML parser reads an allowlist other than the generator's description, regexTarget and regexes"];
  }
  if (list.regexes.length !== secrets.length) {
    return [...problems, `a TOML parser reads ${list.regexes.length} pattern(s) for ${secrets.length} reviewed value(s)`];
  }
  list.regexes.forEach((regex, index) => {
    if (regex !== `^${escapeRegex(secrets[index])}$`) problems.push(`pattern ${index + 1}: a TOML parser reads something other than the entry's exact value`);
  });
  return problems;
}

// Checks that a `.gitleaks.toml` is exactly what this module renders for its own entries: the
// default rules on, one allowlist, and every entry a reviewed verdict comment whose fingerprint is
// the SHA-256 of one exact, anchored value. A broad regex, a `paths` or `stopwords` key, a second
// allowlist or any hand edit fails, so the gitleaks gates cannot go green on a widened config.
//
// The file is read twice. The line reading above is checked against a real TOML parser's reading
// (`read`, by default Python's tomllib), so a value that ends its TOML string early and adds a
// pattern of its own cannot pass: the two readings would disagree on the patterns.
export function lintConfig(text, { read = readToml } = {}) {
  const source = String(text);
  if (!source.startsWith(HEADER)) {
    return { ok: false, values: 0, problems: ["the file does not start with the generated header (default rules on, nothing else)"] };
  }
  const problems = [];
  const entries = [];
  const lines = source.slice(HEADER.length).split("\n");
  if (lines.length > 1) {
    let index = 0;
    for (const expected of ["", ...PREAMBLE]) {
      if (lines[index] !== expected) problems.push(`expected ${JSON.stringify(expected)} after the header, found ${JSON.stringify(lines[index] ?? "")}`);
      index += 1;
    }
    while (problems.length === 0 && index < lines.length && lines[index] !== "]") {
      const comment = /^ {2}# ([0-9a-f]{12}) (\S+): (.*\S) \(([^()]*)\)$/.exec(lines[index]);
      const regex = /^ {2}'''\^(.*)\$''',$/.exec(lines[index + 1] ?? "");
      if (!comment || !regex) {
        problems.push(`regexes line ${index - PREAMBLE.length}: every entry is a verdict comment, then one anchored exact-value regex`);
        break;
      }
      try {
        const secret = unescapeRegex(regex[1]);
        if (fingerprint(secret) !== comment[1]) problems.push(`entry ${comment[1]}: the fingerprint is not the value's`);
        if (entries.some((entry) => entry.fp12 === comment[1])) problems.push(`entry ${comment[1]}: listed twice`);
        entries.push({ fp12: comment[1], rules: comment[2], reason: comment[3], shown: comment[4], secret });
      } catch (error) {
        problems.push(`entry ${comment[1]}: ${error instanceof Error ? error.message : String(error)}`);
      }
      index += 2;
    }
  }
  if (problems.length === 0 && renderEntries(entries) !== source) {
    problems.push("the file differs from what gitleaks-allowlist.mjs renders for its own entries (an extra key, table or line, or a non-canonical escape)");
  }
  if (problems.length === 0) {
    const parsed = read(source);
    if (!parsed.ok) problems.push(`the TOML reading failed, so the check cannot pass: ${parsed.error}`);
    else problems.push(...checkParsedConfig(parsed.value, entries.map((entry) => entry.secret)));
  }
  return { ok: problems.length === 0, values: entries.length, problems };
}

// The verdicts recorded in an existing `.gitleaks.toml` (its entry comments), so a regeneration
// keeps every earlier review and only a new value needs a new decision.
export function decisionsFromToml(text) {
  const decisions = {};
  for (const line of String(text).split("\n")) {
    const match = /^\s*#\s([0-9a-f]{12})\s\S+:\s(.*\S)\s\(([^()]*)\)\s*$/.exec(line);
    if (match) decisions[match[1]] = { verdict: "synthetic", reason: match[2] };
  }
  return decisions;
}

function parseArgs(argv) {
  const options = { decisions: null, previous: null, out: null, input: null };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (!["--decisions", "--previous", "--out", "--input"].includes(flag)) throw new Error(`unknown argument ${flag}`);
    const value = argv[index + 1];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    options[flag.slice(2)] = value;
    index += 1;
  }
  if ((!options.decisions && !options.previous) || !options.out) throw new Error("--out and --decisions or --previous are required");
  return options;
}

function runCheck(file) {
  const { ok, values, problems } = lintConfig(readFileSync(file, "utf8"));
  if (ok) console.log(`${file}: ${values} reviewed exact value(s), nothing broader (a TOML parser reads the same ${values} pattern(s))`);
  for (const problem of problems) console.error(`${file}: ${problem}`);
  process.exitCode = ok ? 0 : 1;
}

function runCli() {
  try {
    if (process.argv[2] === "--check") {
      if (!process.argv[3] || process.argv.length > 4) throw new Error("usage: gitleaks-allowlist.mjs --check <.gitleaks.toml>");
      runCheck(process.argv[3]);
      return;
    }
    const options = parseArgs(process.argv.slice(2));
    const decisions = {
      ...(options.previous ? decisionsFromToml(readFileSync(options.previous, "utf8")) : {}),
      ...(options.decisions ? JSON.parse(readFileSync(options.decisions, "utf8")) : {}),
    };
    const text = readFileSync(options.input ?? 0, "utf8").trim();
    const { values, unreviewed } = collectValues(text === "" ? [] : JSON.parse(text), decisions);
    if (unreviewed.length > 0) {
      console.error(`${unreviewed.length} finding value(s) have no "synthetic" verdict; nothing was written:`);
      for (const entry of unreviewed) console.error(`- ${entry.fp12} ${entry.rule} ${entry.locations.join(", ")}`);
      process.exitCode = 1;
      return;
    }
    writeFileSync(options.out, renderToml(values));
    console.log(`wrote ${options.out}: ${values.length} reviewed synthetic value(s)`);
  } catch (error) {
    console.error(`gitleaks-allowlist failed closed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) runCli();
