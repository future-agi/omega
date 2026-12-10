#!/usr/bin/env node
// Turns a gitleaks or trufflehog JSON report into findings that never carry a secret value.
//
// Each finding keeps the rule, file, line, commit and a 12-hex fingerprint of the secret
// (the first 12 hex digits of its SHA-256), so the same value can be followed across commits
// without being written down. The raw report is read from stdin, so it never has to touch disk:
//
//   gitleaks git -f json -r - --log-opts="--full-history <ref>" <repo> \
//     | node scripts/release/public-snapshot/secret-findings.mjs --tool gitleaks --out findings.json
//
// The class is a triage aid, not a verdict: "marked-fixture" means the value announces itself as
// synthetic (EXAMPLE, FAKE, CANARY, ...); "test-path" means it sits in a test or fixture file;
// everything else is "needs-review". A reviewer reads `context`, the matched line with every
// long token masked, and decides.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const FIXTURE_MARKERS =
  /EXAMPLE|FAKE|CANARY|DUMMY|PLACEHOLDER|REDACTED|NOT[-_ ]?A[-_ ]?REAL|NOTREAL|CHANGE[-_]?ME|YOUR[-_]|X{6,}|0123456789|ABCDEF0123|SAMPLE|MOCK|FIXTURE|TEST|<[^<>\s]{1,40}>|\$\{[^}]+\}|\{\{[^}]+\}\}/i;
const TEST_PATH =
  /(^|\/)(__tests__|__fixtures__|fixtures?|testdata|test|tests|e2e|mocks?)\/|\.(test|spec)\.[cm]?[jt]sx?$|_test\.(py|go)$|(^|\/)test_[^/]+\.py$/i;
// Any run this long in the masked context is replaced, so a value the scanner reported in a
// different form than it appears on the line (decoded, split, re-quoted) is still not printed.
const LONG_TOKEN = /[A-Za-z0-9+/=_.~-]{16,}/g;

export function fingerprint(value) {
  return createHash("sha256").update(String(value ?? ""), "utf8").digest("hex").slice(0, 12);
}

export function classifyFinding({ secret, file }) {
  if (FIXTURE_MARKERS.test(String(secret ?? ""))) return "marked-fixture";
  if (TEST_PATH.test(String(file ?? ""))) return "test-path";
  return "needs-review";
}

export function maskContext(line, secrets) {
  let text = String(line ?? "");
  for (const secret of secrets) {
    const value = String(secret ?? "");
    if (value.length >= 4) text = text.split(value).join(`<secret:${fingerprint(value)}>`);
  }
  text = text.replace(LONG_TOKEN, (token) => (token.startsWith("<secret:") ? token : `<masked:${token.length}>`));
  return text.length > 240 ? `${text.slice(0, 240)}...` : text;
}

// Value metadata a reviewer can triage on without seeing the value: its character classes, its
// length and its Shannon entropy in bits per character.
export function describeShape(value) {
  const text = String(value ?? "");
  let kind = "mixed";
  if (/^[0-9a-f]+$/i.test(text)) kind = "hex";
  else if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text)) kind = "uuid";
  else if (/^[a-z]+(?:[-_.][a-z0-9]+)+$/i.test(text) && !/\d{6,}/.test(text)) kind = "words";
  else if (/[\s\n]/.test(text)) kind = "multiline";
  const counts = new Map();
  for (const character of text) counts.set(character, (counts.get(character) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / text.length;
    entropy -= p * Math.log2(p);
  }
  return { kind, length: text.length, entropy: Math.round(entropy * 10) / 10 };
}

// The identifier the value is assigned to on its line (`apiKey`, `dedupeKey`, `FI_SECRET_KEY`),
// which is often the fastest way to tell a credential from a digest or an idempotency key.
export function keyNameBefore(line, secret) {
  const text = String(line ?? "");
  const value = String(secret ?? "");
  const index = value ? text.indexOf(value) : -1;
  if (index <= 0) return null;
  const match = /([A-Za-z_][A-Za-z0-9_.-]{0,48})["'`]?\s*(?::|=|,|\s)\s*["'`]?\s*$/.exec(text.slice(Math.max(0, index - 80), index));
  return match ? match[1] : null;
}

function shortCommit(commit) {
  return typeof commit === "string" && /^[0-9a-f]{12,40}$/i.test(commit) ? commit.slice(0, 12).toLowerCase() : null;
}

export function normalizeGitleaks(report) {
  if (!Array.isArray(report)) throw new Error("gitleaks report must be a JSON array");
  return report.map((item) => {
    const secret = item.Secret ?? "";
    return {
      tool: "gitleaks",
      rule: String(item.RuleID ?? "unknown"),
      file: String(item.File ?? ""),
      line: Number.isInteger(item.StartLine) ? item.StartLine : null,
      commit: shortCommit(item.Commit),
      fp12: fingerprint(secret),
      class: classifyFinding({ secret, file: item.File }),
      shape: describeShape(secret),
      keyName: keyNameBefore(item.Line ?? item.Match ?? "", secret),
      context: maskContext(item.Line ?? item.Match ?? "", [secret, item.Match]),
    };
  });
}

function trufflehogLocation(item) {
  const data = item?.SourceMetadata?.Data ?? {};
  const git = data.Git ?? data.Github ?? null;
  if (git) return { file: git.file ?? "", line: git.line ?? null, commit: git.commit ?? null };
  const fs = data.Filesystem ?? null;
  if (fs) return { file: fs.file ?? "", line: fs.line ?? null, commit: null };
  return { file: "", line: null, commit: null };
}

export function normalizeTrufflehog(text) {
  const findings = [];
  for (const raw of String(text).split("\n")) {
    const line = raw.trim();
    if (!line.startsWith("{")) continue;
    let item;
    try {
      item = JSON.parse(line);
    } catch {
      continue;
    }
    if (!item.DetectorName && !item.DetectorType) continue;
    const secret = item.RawV2 || item.Raw || "";
    const where = trufflehogLocation(item);
    findings.push({
      tool: "trufflehog",
      rule: String(item.DetectorName ?? item.DetectorType),
      verified: item.Verified === true,
      verificationError: item.VerificationError ? true : false,
      file: String(where.file),
      line: Number.isInteger(where.line) ? where.line : null,
      commit: shortCommit(where.commit),
      fp12: fingerprint(secret),
      class: item.Verified === true ? "verified-live" : classifyFinding({ secret, file: where.file }),
      shape: describeShape(secret),
      keyName: null,
      context: maskContext(item.Redacted ?? "", [item.Raw, item.RawV2]),
    });
  }
  return findings;
}

export function dedupe(findings) {
  const seen = new Map();
  for (const finding of findings) {
    const key = [finding.tool, finding.rule, finding.file, finding.line, finding.commit, finding.fp12].join("\u0000");
    if (!seen.has(key)) seen.set(key, finding);
  }
  return [...seen.values()].sort((a, b) =>
    a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0) || a.rule.localeCompare(b.rule)
    || String(a.commit).localeCompare(String(b.commit)));
}

// One entry per distinct secret value: where it first appears and how often.
export function summarize(findings) {
  const byValue = new Map();
  for (const finding of findings) {
    const entry = byValue.get(finding.fp12) ?? {
      fp12: finding.fp12,
      rules: new Set(),
      classes: new Set(),
      files: new Set(),
      commits: new Set(),
      verified: false,
      keyNames: new Set(),
      shape: finding.shape ?? null,
      occurrences: 0,
      first: { file: finding.file, line: finding.line, commit: finding.commit },
    };
    entry.rules.add(finding.rule);
    entry.classes.add(finding.class);
    entry.files.add(finding.file);
    if (finding.commit) entry.commits.add(finding.commit);
    entry.verified ||= finding.verified === true;
    if (finding.keyName) entry.keyNames.add(finding.keyName);
    entry.occurrences += 1;
    byValue.set(finding.fp12, entry);
  }
  const values = [...byValue.values()].map((entry) => ({
    fp12: entry.fp12,
    rules: [...entry.rules].sort(),
    class: entry.verified ? "verified-live"
      : entry.classes.has("needs-review") ? "needs-review"
        : entry.classes.has("test-path") ? "test-path" : "marked-fixture",
    files: [...entry.files].sort(),
    keyNames: [...entry.keyNames].sort(),
    shape: entry.shape,
    commits: entry.commits.size,
    occurrences: entry.occurrences,
    first: entry.first,
  })).sort((a, b) => a.class.localeCompare(b.class) || a.fp12.localeCompare(b.fp12));
  const counts = {};
  for (const value of values) counts[value.class] = (counts[value.class] ?? 0) + 1;
  return { findingCount: findings.length, distinctValues: values.length, byClass: counts, values };
}

export function parseArgs(argv) {
  const options = { tool: null, out: null, input: null };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === "--tool" || flag === "--out" || flag === "--input") {
      if (value === undefined) throw new Error(`${flag} needs a value`);
      options[flag.slice(2)] = value;
      index += 1;
    } else {
      throw new Error(`unknown argument ${flag}`);
    }
  }
  if (options.tool !== "gitleaks" && options.tool !== "trufflehog") throw new Error("--tool must be gitleaks or trufflehog");
  return options;
}

export function normalizeReport(tool, text) {
  if (tool === "gitleaks") {
    const trimmed = String(text).trim();
    return dedupe(normalizeGitleaks(trimmed === "" ? [] : JSON.parse(trimmed)));
  }
  return dedupe(normalizeTrufflehog(text));
}

function runCli() {
  try {
    const options = parseArgs(process.argv.slice(2));
    const text = readFileSync(options.input ?? 0, "utf8");
    const findings = normalizeReport(options.tool, text);
    const summary = summarize(findings);
    const document = { tool: options.tool, generatedBy: "secret-findings.mjs", ...summary, findings };
    if (options.out) writeFileSync(options.out, `${JSON.stringify(document, null, 1)}\n`);
    const classes = Object.entries(summary.byClass).map(([name, count]) => `${name} ${count}`).join(", ") || "none";
    console.log(`${options.tool}: ${summary.findingCount} finding(s), ${summary.distinctValues} distinct value(s): ${classes}`);
  } catch (error) {
    console.error(`secret-findings failed closed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) runCli();
