// The coverage check on `gitleaks git`: what git says gitleaks had to scan, what gitleaks says it
// scanned, and a scan that comes up short (the fix-round-2 finding: one run of the same full-history
// command scanned 3,088 of 3,324 commits, exited 0 and printed no error).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { commitsToScan, DEFAULT_RULES, judgeCoverage, parseArgs, parseScanSummary, scanGitHistory, stripAnsi } from "./gitleaks-coverage.mjs";
import { git } from "./snapshot-git.mjs";

const HAVE_GITLEAKS = spawnSync("gitleaks", ["version"], { encoding: "utf8" }).status === 0;
const SHA = (digit) => digit.repeat(40);
// gitleaks 8.30.1's stderr at log level info, byte for byte (colour codes included).
const STDERR = "\u001b[90m2:00PM\u001b[0m \u001b[32mINF\u001b[0m \u001b[1m2 commits scanned.\u001b[0m\n"
  + "\u001b[90m2:00PM\u001b[0m \u001b[32mINF\u001b[0m \u001b[1mscanned ~9 bytes (9 bytes) in 68ms\u001b[0m\n"
  + "\u001b[90m2:00PM\u001b[0m \u001b[32mINF\u001b[0m \u001b[1mno leaks found\u001b[0m\n";

function scratch(name) {
  return mkdtempSync(join(tmpdir(), `omega-coverage-${name}-`));
}

const DEV = { GIT_AUTHOR_NAME: "Dev", GIT_AUTHOR_EMAIL: "dev@example.com", GIT_COMMITTER_NAME: "Dev", GIT_COMMITTER_EMAIL: "dev@example.com" };

function commit(root, message, extra = []) {
  git(["add", "-A"], { cwd: root });
  git(["commit", "-q", ...extra, "-m", message], { cwd: root, env: DEV });
}

/** One commit of each kind: what gitleaks 8.30 counts, and what it does not. */
function kindsRepository() {
  const root = scratch("kinds");
  git(["init", "-q", "-b", "main"], { cwd: root });
  writeFileSync(join(root, "a.txt"), "hello\n");
  commit(root, "adds a text file (counted)");
  rmSync(join(root, "a.txt"));
  commit(root, "deletes it (not counted)");
  commit(root, "empty (not counted)", ["--allow-empty"]);
  writeFileSync(join(root, "b.bin"), Buffer.from([0x78, 0x00, 0x79]));
  commit(root, "adds a binary file (not counted unless an archive)");
  writeFileSync(join(root, "c.txt"), "hi\n");
  commit(root, "adds another text file (counted)");
  git(["mv", "c.txt", "d.txt"], { cwd: root });
  commit(root, "renames it (not counted)");
  writeFileSync(join(root, "e.txt"), "");
  commit(root, "adds an empty file (not counted)");
  git(["checkout", "-q", "-b", "side"], { cwd: root });
  writeFileSync(join(root, "f.txt"), "side\n");
  commit(root, "side branch (counted)");
  git(["checkout", "-q", "main"], { cwd: root });
  git(["merge", "-q", "--no-ff", "-m", "merge (never counted)", "side"], { cwd: root, env: DEV });
  return root;
}

/** A stand-in gitleaks: each call reads its counter and prints the scripted count and report. */
function stubGitleaks(directory, script) {
  const counter = join(directory, "calls");
  const path = join(directory, "gitleaks");
  writeFileSync(join(directory, "script.json"), JSON.stringify(script));
  writeFileSync(path, `#!/bin/sh
n=$(cat "${counter}" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "${counter}"
node -e 'const s = require(process.argv[1])[Number(process.argv[2]) - 1]; process.stderr.write(s.stderr); process.stdout.write(s.stdout); process.exit(s.status ?? 0);' "${join(directory, "script.json")}" "$n"
`);
  chmodSync(path, 0o755);
  return path;
}

const scanned = (count) => ({ stderr: `INF ${count} commits scanned.\nINF scanned ~100 bytes (100 bytes) in 1s\n`, stdout: "[]" });

test("parseScanSummary reads gitleaks' own lines, colour codes and all", () => {
  assert.equal(stripAnsi(STDERR).split("\n")[0], "2:00PM INF 2 commits scanned.");
  assert.deepEqual(parseScanSummary(STDERR), { commits: 2, bytes: 9, partial: false });
  assert.deepEqual(parseScanSummary("WRN partial scan completed in 3s\n"), { commits: null, bytes: null, partial: true });
  assert.equal(parseScanSummary("INF 1 commit scanned.\n").commits, 1);
  assert.equal(parseScanSummary("").commits, null);
});

test("commitsToScan counts what gitleaks counts: a non-deleted file with a hunk", () => {
  const log = [
    `\u0001${SHA("a")}`, "", ":000000 100644 0000000 45b983b A\tnew.txt", "1\t0\tnew.txt",
    // Lines removed from a file that stays: gitleaks scans the hunk, so the commit is counted.
    `\u0001${SHA("b")}`, "", ":100644 100644 45b983b 0000000 M\tdoc.md", "0\t1\tdoc.md",
    `\u0001${SHA("c")}`, "", ":100644 000000 ce01362 0000000 D\told.txt", "0\t2373\told.txt",
    `\u0001${SHA("d")}`,
    `\u0001${SHA("e")}`, "", ":000000 100644 0000000 d5d0b8b A\tb.bin", "-\t-\tb.bin",
    `\u0001${SHA("f")}`, "", ":100644 100644 45b983b 45b983b R100\tc.txt\td.txt", "0\t0\tc.txt => d.txt",
    `\u0001${SHA("1")}`, "", ":100644 000000 ce01362 0000000 D\tx.txt", ":000000 100644 0000000 e69de29 A\t.gitkeep", "0\t1\tx.txt", "0\t0\t.gitkeep",
    "",
  ].join("\n");
  const result = commitsToScan(log);
  assert.equal(result.nonMerge, 7);
  assert.deepEqual(result.mustScan, [SHA("a"), SHA("b")]);
  assert.deepEqual(result.mayScan, [SHA("e")]);
  assert.deepEqual(result.nothing, [
    { commit: "cccccccccccc", reason: "only 1 deletion(s)" },
    { commit: "dddddddddddd", reason: "empty (no file changes)" },
    { commit: "ffffffffffff", reason: "only 1 rename(s), mode change(s) or empty file(s)" },
    { commit: "111111111111", reason: "only 1 deletion(s) and 1 rename(s), mode change(s) or empty file(s)" },
  ]);
  assert.throws(() => commitsToScan(`\u0001not-a-sha\n`), /unreadable commit line/);
  assert.throws(() => commitsToScan(`\u0001${SHA("a")}\n\n:000000 100644 0000000 45b983b A\tx\n`), /1 raw and 0 numstat/);
  assert.throws(() => commitsToScan(`\u0001${SHA("a")}\n\n:000000 100644 0000000 45b983b A\tx\nlots\tof\tx\n`), /unreadable file line 1/);
});

test("judgeCoverage accepts exactly the commits git lists, widened only by binary-only commits", () => {
  const expected = { mustScan: ["a", "b"], mayScan: ["c"] };
  assert.equal(judgeCoverage({ commits: 2, partial: false }, expected).ok, true);
  assert.equal(judgeCoverage({ commits: 3, partial: false }, expected).ok, true);
  assert.match(judgeCoverage({ commits: 1, partial: false }, expected).problem, /scanned 1 commit\(s\), and git lists 2 to 3/);
  assert.match(judgeCoverage({ commits: 4, partial: false }, expected).problem, /scanned 4/);
  assert.match(judgeCoverage({ commits: null, partial: false }, expected).problem, /printed no commit count/);
  assert.match(judgeCoverage({ commits: 2, partial: true }, expected).problem, /partial scan/);
  assert.match(judgeCoverage({ commits: 3, partial: false }, { mustScan: ["a", "b"], mayScan: [] }).problem, /git lists 2 with/);
});

test("real gitleaks counts the commits git lists, on a repository with every kind of commit", { skip: !HAVE_GITLEAKS && "gitleaks is not installed" }, () => {
  const root = kindsRepository();
  const work = scratch("config");
  try {
    const config = join(work, "default.toml");
    writeFileSync(config, DEFAULT_RULES);
    const scan = scanGitHistory({ repo: root, revisions: ["--all"], config });
    assert.equal(scan.error, null);
    assert.equal(scan.ok, true, JSON.stringify(scan.runs));
    assert.equal(scan.expected.nonMerge, 8);
    assert.equal(scan.expected.mustScan, 3);
    assert.equal(scan.expected.mayScan, 1);
    assert.equal(scan.expected.nothingToScan, 4);
    assert.equal(scan.runs.length, 1);
    assert.equal(scan.runs[0].commits, 3, "the binary-only commit is not an archive, so gitleaks does not count it");
    assert.deepEqual(scan.findings, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
});

test("a short scan fails closed, is retried once, and both attempts are recorded", () => {
  const root = kindsRepository();
  const work = scratch("stub");
  try {
    const config = join(work, "default.toml");
    writeFileSync(config, DEFAULT_RULES);
    const run = (script, attempts = 2) => {
      const directory = mkdtempSync(join(work, "s-"));
      return scanGitHistory({ repo: root, revisions: ["--all"], config, gitleaks: stubGitleaks(directory, script), attempts });
    };

    const short = run([scanned(2), scanned(2)]);
    assert.equal(short.ok, false);
    assert.equal(short.error, null);
    assert.deepEqual(short.runs.map((item) => [item.commits, item.ok]), [[2, false], [2, false]]);
    assert.match(short.runs[0].problem, /scanned 2 commit\(s\), and git lists 3 to 4 with something to scan/);

    const recovered = run([scanned(2), scanned(3)]);
    assert.equal(recovered.ok, true);
    assert.deepEqual(recovered.runs.map((item) => [item.commits, item.ok]), [[2, false], [3, true]]);

    // A finding from the short attempt is kept even though the full attempt reported none.
    const secret = "AK" + "IA" + "Q7Z4ZJXM5V2LWH3K";
    const report = JSON.stringify([{ RuleID: "aws-access-token", File: "a.txt", StartLine: 1, Commit: "a".repeat(40), Secret: secret, Line: `k=${secret}` }]);
    const kept = run([{ ...scanned(2), stdout: report }, scanned(3)]);
    assert.equal(kept.ok, true);
    assert.equal(kept.findings.length, 1);
    assert.ok(!JSON.stringify(kept).includes(secret), "the result never holds the value");

    assert.match(run([{ stderr: "INF no leaks found\n", stdout: "[]" }], 1).runs[0].problem, /printed no commit count/);
    assert.match(run([{ stderr: "WRN partial scan completed in 3s\nINF 3 commits scanned.\n", stdout: "[]" }], 1).runs[0].problem, /partial scan/);
    const broken = run([{ stderr: "FTL cannot open repository\n", stdout: "", status: 1 }, scanned(3)]);
    assert.equal(broken.ok, false);
    assert.match(broken.error, /gitleaks failed: .*cannot open repository/);
    assert.equal(broken.runs.length, 1, "a failed gitleaks is not retried as if it were short");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
});

test("scanGitHistory refuses a .gitleaksignore and odd revision arguments before scanning", () => {
  const root = kindsRepository();
  try {
    writeFileSync(join(root, ".gitleaksignore"), "a.txt:aws-access-token:1\n");
    const refused = scanGitHistory({ repo: root, revisions: ["--all"], config: "/nonexistent.toml", gitleaks: "/nonexistent/gitleaks" });
    assert.equal(refused.ok, false);
    assert.match(refused.error, /\.gitleaksignore, which gitleaks always reads/);
    rmSync(join(root, ".gitleaksignore"));
    assert.match(scanGitHistory({ repo: root, revisions: ["main; rm -rf x"], config: "x" }).error, /plain git log arguments/);
    assert.match(scanGitHistory({ repo: root, revisions: [], config: "x" }).error, /plain git log arguments/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the CLI's arguments are validated", () => {
  assert.deepEqual(parseArgs(["--repo", "r", "--out", "o", "--", "--full-history", "release", "b49d0b97a"]), {
    repo: "r", config: null, out: "o", attempts: 2, revisions: ["--full-history", "release", "b49d0b97a"],
  });
  assert.throws(() => parseArgs(["--repo", "r", "--out", "o"]), /usage/);
  assert.throws(() => parseArgs(["--repo", "r", "--out", "o", "--attempts", "9", "--", "x"]), /1 to 5/);
  assert.throws(() => parseArgs(["--push", "x"]), /unknown argument/);
});
