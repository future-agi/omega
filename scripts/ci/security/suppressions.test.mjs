// Fix round 2 of OSS-CI-PUBLIC: baseline.json is the only way a finding passes, for every scanner.
// Binary-free: stand-in scanners record how the kit runs them (their arguments, and what the files
// the kit hands them hold). The self-test (selftest-suppressions.mjs) proves the same rows against
// the pinned binaries. Each test here fails on round 1's adapters, scan export or gate.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { osvScan, osvScanner, semgrep } from "./adapters.mjs";
import { gate } from "./gate.mjs";
import { exportTree } from "./scan.mjs";
import { REPO_ROOT } from "./seeds.mjs";
import { refuseSuppressionFiles, SUPPRESSIONS, suppressionFilesIn } from "./suppressions.mjs";

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

function inTemp(body) {
  const dir = mkdtempSync(join(tmpdir(), "omega-suppressions-"));
  try {
    return body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function put(root, rel, text, mode) {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
  if (mode) chmodSync(join(root, rel), mode);
}

/** A stand-in scanner: logs each argument, and the contents of the file after `watch`, then prints `out`. */
function standIn(dir, name, { watch = "", out = "", code = 0, extra = "" } = {}) {
  const log = join(dir, `${name}.log`);
  put(dir, name, [
    "#!/bin/sh",
    'prev=""',
    `for a in "$@"; do echo "arg=$a" >> "${log}"; if [ "$prev" = "${watch}" ]; then echo "watched-lines=$(grep -vc '^#' "$a")" >> "${log}"; fi; prev="$a"; done`,
    extra,
    `printf '%s' '${out}'`,
    `exit ${code}`,
    "",
  ].join("\n"), 0o755);
  return { path: join(dir, name), log: () => readFileSync(log, "utf8").split("\n").filter(Boolean) };
}

test("every scanner's in-tree suppressions are listed, each with how the kit closes it, and the doc names each", () => {
  assert.deepEqual(Object.keys(SUPPRESSIONS).sort(), ["actionlint", "gitleaks", "osv-scanner", "semgrep", "zizmor"]);
  const doc = readFileSync(join(REPO_ROOT, "docs/maintainers/CI-SECURITY.md"), "utf8");
  for (const [tool, rows] of Object.entries(SUPPRESSIONS)) {
    for (const row of rows) {
      assert.ok(row.mechanism && row.closed, `${tool}: ${JSON.stringify(row)}`);
      for (const file of row.files ?? []) assert.ok(doc.includes(`\`${file}\``), `CI-SECURITY.md does not name ${file}`);
    }
  }
  for (const flag of ["--ignore-gitleaks-allow", "--max-archive-depth", "--disable-nosem", "--no-ignores", "-config-file", "--config"]) assert.ok(doc.includes(flag), `CI-SECURITY.md does not name ${flag}`);
});

test("a suppression file is refused wherever it sits in the scanned tree, and .git is not read", () => {
  inTemp((root) => {
    put(root, "a/b/.semgrepignore", "x\n");
    put(root, "osv-scanner.toml", "");
    put(root, "c/.gitleaksignore", "");
    put(root, ".git/osv-scanner.toml", "");
    assert.deepEqual(suppressionFilesIn(root, "semgrep"), ["a/b/.semgrepignore"]);
    assert.deepEqual(suppressionFilesIn(root, "osv-scanner"), ["osv-scanner.toml"]);
    assert.throws(() => refuseSuppressionFiles(root, "gitleaks"), /c\/\.gitleaksignore would make gitleaks skip findings/);
    assert.doesNotThrow(() => refuseSuppressionFiles(join(root, "c"), "semgrep"), "each tool is refused only its own files");
  });
});

test("OSV-Scanner reads the kit's empty config, never one in the tree, and a lockfile it read as empty fails the scan", () => {
  inTemp((dir) => {
    const tree = join(dir, "tree");
    put(tree, "a/package-lock.json", "{}");
    put(tree, "b/package-lock.json", "{}");
    const report = JSON.stringify({ results: [{ source: { path: join(tree, "a/package-lock.json") }, packages: [{ package: { ecosystem: "npm", name: "x", version: "1.0.0" }, groups: [] }] }] });
    const osv = standIn(dir, "osv-scanner", { watch: "--config", out: report });
    assert.throws(() => osvScan({ "osv-scanner": osv.path }, ["a/package-lock.json", "b/package-lock.json"], tree), /read no package from b\/package-lock\.json/);
    const args = osv.log();
    assert.ok(args.includes("arg=--all-packages"), "every package is listed, so the floor can count them");
    assert.ok(args.includes("arg=--config"));
    assert.ok(args.includes("watched-lines=0"), "the config the kit hands OSV-Scanner holds no directive");
    assert.deepEqual(osvScan({ "osv-scanner": osv.path }, ["a/package-lock.json"], tree), []);
    put(tree, "b/osv-scanner.toml", "[[IgnoredVulns]]\nid = \"GHSA-x\"\n");
    assert.throws(() => osvScanner({ "osv-scanner": osv.path }, ["a/package-lock.json"], tree), /b\/osv-scanner\.toml would make osv-scanner skip findings/);
  });
});

test("Semgrep runs with nosemgrep disabled, no size limit, the kit's empty .semgrepignore (so no default skip list), and a floor", () => {
  inTemp((dir) => {
    const tree = join(dir, "tree");
    put(tree, "test/a.js", "x\n");
    put(tree, "src/b.js", "x\n");
    const report = JSON.stringify({ results: [], errors: [], paths: { scanned: ["test/a.js"] } });
    const sg = standIn(dir, "semgrep", { out: report, extra: `echo "ignore-lines=$(grep -vc '^#' .semgrepignore)" >> "${join(dir, "semgrep.log")}"` });
    const tools = { semgrep: sg.path, semgrepRules: join(dir, "r.yaml"), semgrepOwnRules: join(dir, "o.yaml") };
    assert.deepEqual(semgrep(tools, ["."], tree, { expected: ["test/a.js"] }), []);
    const args = sg.log();
    for (const flag of ["--disable-nosem", "--no-git-ignore", "--metrics"]) assert.ok(args.includes(`arg=${flag}`), flag);
    assert.ok(args.join(" ").includes("arg=--max-target-bytes arg=0"));
    assert.ok(!args.includes("arg=--exclude"), "nothing is excluded");
    assert.ok(args.includes("ignore-lines=0"), "during the run the root .semgrepignore holds no pattern");
    assert.ok(!existsSync(join(tree, ".semgrepignore")), "the kit's .semgrepignore is removed after the run");
    assert.throws(() => semgrep(tools, ["."], tree, { expected: ["test/a.js", "src/b.js"] }), /Semgrep did not read 1 tracked file\(s\) it must: src\/b\.js/);
    put(tree, "src/.semgrepignore", "b.js\n");
    assert.throws(() => semgrep(tools, ["."], tree), /src\/\.semgrepignore would make semgrep skip findings/);
  });
});

test("a tree scan reads the commit's blobs as stored: a committed .gitattributes cannot drop or rewrite a file", () => {
  inTemp((root) => {
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    put(root, "repo/packages/evil/a.js", 'const planted = "hidden by export-ignore under git archive";\n');
    put(root, "repo/subst.txt", "x $Format:%H$\n");
    put(root, "repo/run.sh", "#!/bin/sh\n", 0o755);
    put(root, "repo/.gitattributes", "packages/evil/** export-ignore\nsubst.txt export-subst\n");
    execFileSync("git", ["init", "-q", "repo"], { cwd: root, env });
    const repo = join(root, "repo");
    execFileSync("git", ["add", "-A"], { cwd: repo, env });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "x"], { cwd: repo, env });
    const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, env, encoding: "utf8" }).trim();
    const out = join(root, "out");
    const written = exportTree(commit, out, repo);
    assert.deepEqual(written.sort(), [".gitattributes", "packages/evil/a.js", "run.sh", "subst.txt"]);
    assert.equal(readFileSync(join(out, "packages/evil/a.js"), "utf8"), 'const planted = "hidden by export-ignore under git archive";\n', "export-ignore drops nothing");
    assert.equal(readFileSync(join(out, "subst.txt"), "utf8"), "x $Format:%H$\n", "export-subst rewrites nothing");
    assert.equal(statSync(join(out, "run.sh")).mode & 0o111, 0o111, "an executable stays executable");
  });
});

test("the gate's floor: a complete Semgrep or OSV scan that found nothing while its entries went stale blocks (verdict check d)", () => {
  const entries = (tool, n) => Array.from({ length: n }, (_, i) => ({ tool, fingerprint: sha256(`${tool}-${i}`), reason: "reviewed" }));
  const baseline = (tool) => ({ scannedTools: [tool], entries: entries(tool, tool === "semgrep" ? 12 : 15) });
  assert.deepEqual(gate([], baseline("semgrep"), "2026-10-21").empty, [{ tool: "semgrep", stale: 12 }]);
  assert.equal(gate([], baseline("osv-scanner"), "2026-10-21").ok, false);
  const one = [{ tool: "semgrep", fingerprint: sha256("semgrep-0"), rule: "r", file: "f", severity: "high" }];
  assert.equal(gate(one, baseline("semgrep"), "2026-10-21").ok, true, "a scan that matched a reviewed entry read something");
  assert.equal(gate([], { scannedTools: ["semgrep"], entries: [] }, "2026-10-21").ok, true, "no finding and no baseline entry is a clean tree");
  assert.equal(gate([], { scannedTools: [], entries: entries("gitleaks", 3) }, "2026-10-21").ok, true, "a commit-range scan is not complete, so the floor does not apply");
});

test("the kit's own scanner configs allow nothing beyond what is reviewed here: one gitleaks digest allowlist, no zizmor ignore", () => {
  // The kit's configs live in the tree too, so a change to them is a change to what passes: it needs
  // the second reviewer (CI-SECURITY.md), and this test makes such a change a two-file change.
  const gitleaks = readFileSync(join(REPO_ROOT, "scripts/ci/security/gitleaks.toml"), "utf8").split("\n").filter((line) => line.trim() && !line.startsWith("#"));
  assert.deepEqual(gitleaks, [
    'title = "omega-oss"',
    "[extend]",
    "useDefault = true",
    "[[allowlists]]",
    'description = "sha256 digests in the scanner kit\'s baseline and self-test record"',
    'condition = "AND"',
    'targetRules = ["generic-api-key"]',
    "paths = ['''(^|/)scripts/ci/security/baseline\\.json$''', '''(^|/)scripts/ci/security/selftest/expected\\.json$''']",
    'regexTarget = "secret"',
    "regexes = ['''^[0-9a-f]{64}$''']",
  ]);
  const zizmor = readFileSync(join(REPO_ROOT, "scripts/ci/security/zizmor.yml"), "utf8").split("\n").filter((line) => line.trim() && !line.trim().startsWith("#"));
  assert.deepEqual(zizmor, ["rules:", "  unpinned-uses:", "    config:", "      policies:", '        "*": hash-pin']);
});
