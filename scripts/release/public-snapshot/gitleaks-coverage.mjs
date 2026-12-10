#!/usr/bin/env node
// `gitleaks git` with a coverage check: the scan passes only if gitleaks scanned every commit that
// had something to scan.
//
// gitleaks can scan fewer commits than it was given and still exit 0, with no error line (seen on
// this repository's history at a load average of 60 to 130: 3,088 of 3,324 commits in one run, the
// full 3,324 in the next two). Its report alone cannot show that. So the scan runs at log level
// info, the "N commits scanned." line is read, and N is compared with what git says gitleaks had to
// scan. A run that is short, reports a partial scan or prints no count fails; one more attempt is
// made, and every attempt is recorded. Findings from a short attempt are kept, never dropped.
//
// What gitleaks counts (gitleaks 8.30, measured): a non-merge commit with at least one file that is
// not deleted and has a text hunk. A commit that only deletes files, only renames them or changes
// their mode, only adds empty files, or is empty, is not counted. A commit whose only non-deleted
// files are binary may be counted (archives) or not, so it widens the accepted range.
//
// The gates also turn off the two ways a tree can silence gitleaks from the inside: inline
// `gitleaks:allow` comments (--ignore-gitleaks-allow) and a `.gitleaksignore` file (refused; gitleaks
// reads one from the scanned directory whatever --gitleaks-ignore-path says).
//
//   node scripts/release/public-snapshot/gitleaks-coverage.mjs --repo <repository> \
//     [--config <.gitleaks.toml>] [--attempts 2] --out <findings.json> -- <git log revisions...>
//
// Without --config, gitleaks' default rules are used (never a config found in the repository). The
// raw report stays in memory; the output holds rule, file, line, commit and fingerprint only. Exit 0
// when the coverage is complete (findings are listed for review, not judged here), 1 when it is
// short after every attempt, 2 when the scan could not run.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { dedupe, normalizeReport, summarize } from "./secret-findings.mjs";
import { isolatedGitEnv } from "./snapshot-git.mjs";

export const DEFAULT_RULES = "[extend]\nuseDefault = true\n";
const ANSI = /\u001b\[[0-9;]*m/g;

export function stripAnsi(text) {
  return String(text ?? "").replace(ANSI, "");
}

// The scan summary gitleaks prints on stderr at log level info.
export function parseScanSummary(stderr) {
  const text = stripAnsi(stderr);
  const commits = /(\d+) commits? scanned\./.exec(text);
  const bytes = /scanned ~(\d+) bytes/.exec(text);
  return {
    commits: commits ? Number(commits[1]) : null,
    bytes: bytes ? Number(bytes[1]) : null,
    partial: /partial scan/i.test(text),
  };
}

function nothingToScan(raw, deleted, unchanged) {
  if (raw === 0) return "empty (no file changes)";
  const parts = [];
  if (deleted > 0) parts.push(`${deleted} deletion(s)`);
  if (unchanged > 0) parts.push(`${unchanged} rename(s), mode change(s) or empty file(s)`);
  return `only ${parts.join(" and ")}`;
}

// Reads `git log --no-merges --format=%x01%H --raw --numstat` output: the commits gitleaks must
// scan (`mustScan`), the ones it may count (`mayScan`, binary files only) and the ones with nothing
// to scan, each with its reason. Anything it cannot read throws, so the check cannot pass on a
// misread log.
export function commitsToScan(logText) {
  const mustScan = [];
  const mayScan = [];
  const nothing = [];
  const blocks = String(logText).split("\u0001").slice(1);
  for (const block of blocks) {
    const [sha, ...rest] = block.split("\n");
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`unreadable commit line ${JSON.stringify(sha.slice(0, 50))}`);
    const lines = rest.filter((line) => line !== "");
    const raw = lines.filter((line) => line.startsWith(":"));
    const numstat = lines.filter((line) => !line.startsWith(":"));
    if (raw.length !== numstat.length) throw new Error(`commit ${sha.slice(0, 12)}: ${raw.length} raw and ${numstat.length} numstat line(s)`);
    let text = false;
    let binary = false;
    let deleted = 0;
    let unchanged = 0;
    raw.forEach((entry, index) => {
      const status = entry.split("\t")[0].split(" ").pop() ?? "";
      const counts = /^(\d+|-)\t(\d+|-)\t/.exec(numstat[index]);
      if (!/^[ACDMRTUX]\d*$/.test(status) || !counts) throw new Error(`commit ${sha.slice(0, 12)}: unreadable file line ${index + 1}`);
      if (status.startsWith("D")) deleted += 1;
      else if (counts[1] === "-" || counts[2] === "-") binary = true;
      else if (Number(counts[1]) + Number(counts[2]) > 0) text = true;
      else unchanged += 1;
    });
    if (text) mustScan.push(sha);
    else if (binary) mayScan.push(sha);
    else nothing.push({ commit: sha.slice(0, 12), reason: nothingToScan(raw.length, deleted, unchanged) });
  }
  return { nonMerge: blocks.length, mustScan, mayScan, nothing };
}

export function judgeCoverage(summary, expected) {
  const low = expected.mustScan.length;
  const high = low + expected.mayScan.length;
  const range = high === low ? `${low}` : `${low} to ${high}`;
  if (summary.partial) return { ok: false, problem: "gitleaks reported a partial scan" };
  if (summary.commits === null) return { ok: false, problem: "gitleaks printed no commit count (it must run at log level info)" };
  if (summary.commits < low || summary.commits > high) {
    return { ok: false, problem: `gitleaks scanned ${summary.commits} commit(s), and git lists ${range} with something to scan` };
  }
  return { ok: true, problem: null };
}

function run(command, args, { cwd, timeoutMs }) {
  const result = spawnSync(command, args, {
    cwd, env: isolatedGitEnv(), encoding: "utf8", maxBuffer: 1024 * 1024 * 1024, timeout: timeoutMs, windowsHide: true,
  });
  return { status: result.error ? null : result.status, error: result.error?.message ?? null, stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? "") };
}

function lastLines(text, count = 6) {
  return stripAnsi(text).trim().split("\n").slice(-count).join("\n");
}

// Scans `revisions` (git log arguments, e.g. ["--all"]) of `repo` with `config`, checking coverage.
// Returns { ok, error, expected, runs, findings }; `ok` means the last attempt covered every commit.
// It never throws for a failed scan, and nothing in the result holds a secret value.
export function scanGitHistory({ repo, revisions, config, gitleaks = "gitleaks", attempts = 2, timeoutMs = 60 * 60 * 1000 }) {
  const fail = (error, extra = {}) => ({ ok: false, error, expected: null, runs: [], findings: [], ...extra });
  if (!Array.isArray(revisions) || revisions.length === 0 || revisions.some((item) => !/^[A-Za-z0-9][A-Za-z0-9._/^~@{}:-]*$|^--[a-z-]+$/.test(item))) {
    return fail("revisions must be plain git log arguments (refs, commits or --options)");
  }
  if (existsSync(join(repo, ".gitleaksignore"))) return fail("the repository has a .gitleaksignore, which gitleaks always reads; remove it");
  const log = run("git", ["log", "--no-merges", "--format=%x01%H", "--raw", "--numstat", ...revisions], { cwd: repo, timeoutMs });
  if (log.status !== 0) return fail(`git log failed: ${log.error ?? lastLines(log.stderr)}`);
  let expected;
  try {
    expected = commitsToScan(log.stdout);
  } catch (error) {
    return fail(`cannot read git log: ${error instanceof Error ? error.message : String(error)}`);
  }
  const ignoreDirectory = mkdtempSync(join(tmpdir(), "omega-gitleaks-ignore-"));
  const runs = [];
  let findings = [];
  try {
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const result = run(gitleaks, [
        "git", "--no-banner", "-l", "info", "-c", resolve(config), "-i", ignoreDirectory, "--ignore-gitleaks-allow",
        "-f", "json", "-r", "-", "--exit-code", "0", `--log-opts=${revisions.join(" ")}`, ".",
      ], { cwd: repo, timeoutMs });
      if (result.status !== 0) {
        runs.push({ attempt, commits: null, bytes: null, ok: false, problem: result.error ?? lastLines(result.stderr) });
        return { ok: false, error: `gitleaks failed: ${runs.at(-1).problem}`, expected: describe(expected), runs, findings };
      }
      const summary = parseScanSummary(result.stderr);
      try {
        findings = dedupe([...findings, ...normalizeReport("gitleaks", result.stdout)]);
      } catch (error) {
        return { ok: false, error: `unreadable report: ${error instanceof Error ? error.message : String(error)}`, expected: describe(expected), runs, findings };
      }
      const verdict = judgeCoverage(summary, expected);
      runs.push({ attempt, commits: summary.commits, bytes: summary.bytes, ok: verdict.ok, problem: verdict.problem });
      if (verdict.ok) break;
    }
  } finally {
    rmSync(ignoreDirectory, { recursive: true, force: true });
  }
  return { ok: runs.at(-1)?.ok === true, error: null, expected: describe(expected), runs, findings };
}

function describe(expected) {
  return {
    nonMerge: expected.nonMerge,
    mustScan: expected.mustScan.length,
    mayScan: expected.mayScan.length,
    nothingToScan: expected.nothing.length,
    // Listed in full up to 50 commits; past that the count is enough to compare runs.
    nothing: expected.nothing.slice(0, 50),
  };
}

export function coverageLine(scan) {
  const last = scan.runs.at(-1);
  const expected = scan.expected;
  if (!expected || !last) return scan.error ?? "no scan ran";
  const attempts = scan.runs.map((run) => `${run.commits ?? "?"}${run.ok ? "" : " (short)"}`).join(", then ");
  return `${last.commits ?? "?"} of ${expected.mustScan}${expected.mayScan ? `+${expected.mayScan}` : ""} commit(s) with something to scan`
    + ` (${expected.nonMerge} non-merge; ${expected.nothingToScan} with nothing to scan)${scan.runs.length > 1 ? `; attempts: ${attempts}` : ""}`;
}

export function parseArgs(argv) {
  const options = { repo: null, config: null, out: null, attempts: 2, revisions: [] };
  const separator = argv.indexOf("--");
  const flags = separator === -1 ? argv : argv.slice(0, separator);
  options.revisions = separator === -1 ? [] : argv.slice(separator + 1);
  for (let index = 0; index < flags.length; index += 1) {
    const flag = flags[index];
    if (!["--repo", "--config", "--out", "--attempts"].includes(flag)) throw new Error(`unknown argument ${flag}`);
    if (flags[index + 1] === undefined) throw new Error(`${flag} needs a value`);
    options[flag.slice(2)] = flag === "--attempts" ? Number(flags[index + 1]) : flags[index + 1];
    index += 1;
  }
  if (!options.repo || !options.out || options.revisions.length === 0) throw new Error("usage: --repo <dir> --out <file> [--config <toml>] [--attempts N] -- <revisions...>");
  if (!Number.isInteger(options.attempts) || options.attempts < 1 || options.attempts > 5) throw new Error("--attempts must be 1 to 5");
  return options;
}

function runCli() {
  let scratch = null;
  try {
    const options = parseArgs(process.argv.slice(2));
    let config = options.config ? resolve(options.config) : null;
    if (!config) {
      scratch = mkdtempSync(join(tmpdir(), "omega-gitleaks-default-"));
      config = join(scratch, "default-rules.toml");
      writeFileSync(config, DEFAULT_RULES);
    }
    const scan = scanGitHistory({ repo: resolve(options.repo), revisions: options.revisions, config, attempts: options.attempts });
    const summary = summarize(scan.findings);
    const document = {
      tool: "gitleaks", generatedBy: "gitleaks-coverage.mjs", revisions: options.revisions,
      config: options.config ? "given" : "gitleaks default rules", coverage: { ok: scan.ok, error: scan.error, expected: scan.expected, runs: scan.runs },
      ...summary, findings: scan.findings,
    };
    writeFileSync(options.out, `${JSON.stringify(document, null, 1)}\n`);
    console.log(`gitleaks git: ${coverageLine(scan)}; ${summary.findingCount} finding(s), ${summary.distinctValues} distinct value(s)`);
    if (scan.error) console.error(`gitleaks-coverage: ${scan.error}`);
    process.exitCode = scan.ok ? 0 : scan.error ? 2 : 1;
  } catch (error) {
    console.error(`gitleaks-coverage failed closed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) runCli();
