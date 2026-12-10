#!/usr/bin/env node
// The scanner self-test: before any scan of the repository is trusted, every wired tool must fire on
// its own seed and report nothing it should not (security PLAN S0/S7; READINESS L26).
//
//   node scripts/ci/security/selftest.mjs --tools <dir> --only workflows,gitleaks,osv-scanner,semgrep [--out <receipt.json>]
//
// `workflows` runs the workflow policy, actionlint and zizmor on each seed workflow separately and
// compares each tool's set of rule ids with expected.json exactly (so the mutable-action-ref and the
// injectable-expression seeds are each refused on their own, and the controls by nobody). The tree
// tools run over the seed directory: each check's expected ids must appear, and every finding must be
// on that tool's seeds and expected or allowed. The seed files themselves must match their recorded
// sha256 first. gitleaks also gets checks with values generated at run time (selftest-generated.mjs):
// its digest allowlist and its own allow paths; and selftest-archives.mjs: a key inside a zip, tar,
// tar.gz or gzip is reported in a tree and in a commit; and selftest-baseline.mjs: the committed
// baseline.json gives gitleaks nothing to report under its default rules, the repo-root .gitleaks.toml
// or the kit's config. Every tool also gets selftest-suppressions.mjs: no
// in-tree suppression it would read (a config file, an ignore file, an inline comment, a default skip
// list) hides a finding. OSV-Scanner also gets selftest-lockfiles.mjs: seeds planted under lockfile
// names the gate once dropped are read and block, and a lock it cannot read, or a file only
// OSV-Scanner's own discovery reads, fails the scan. Seed local actions (expected.json `actions`) are checked by the policy and
// zizmor (actionlint reads workflows only). Exit 0 every check passed; 1 a check failed; 2 usage or a
// tool missing.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkWorkflows, loadPolicy } from "../workflow-policy/check.mjs";
import { actionlint, gitleaks, osvScanner, semgrep, zizmor } from "./adapters.mjs";
import { EXPECTED, REPO_ROOT, SEED_DIR, seedDrift } from "./seeds.mjs";
import { archiveChecks } from "./selftest-archives.mjs";
import { baselineChecks } from "./selftest-baseline.mjs";
import { allowlistCheck, allowPathChecks } from "./selftest-generated.mjs";
import { osvLockfileChecks } from "./selftest-lockfiles.mjs";
import { actionlintSuppressionChecks, gitleaksNestedIgnoreCheck, osvSuppressionChecks, semgrepSuppressionChecks } from "./selftest-suppressions.mjs";

const PARTS = ["workflows", "gitleaks", "osv-scanner", "semgrep"];
const NEEDS = { workflows: ["actionlint", "shellcheck", "zizmor"], gitleaks: ["gitleaks"], "osv-scanner": ["osv-scanner"], semgrep: ["semgrep", "semgrepRules", "semgrepOwnRules"] };
const ZIZMOR_CONFIG = join(REPO_ROOT, "scripts/ci/security/zizmor.yml");
const same = (a, b) => JSON.stringify([...new Set(a)].sort()) === JSON.stringify([...new Set(b)].sort());

function workflowChecks(tools) {
  const loaded = loadPolicy();
  const checks = [];
  for (const [seed, expected] of Object.entries(EXPECTED.workflows)) {
    const rel = `${SEED_DIR}/${seed}`;
    const reported = {
      policy: checkWorkflows([join(REPO_ROOT, rel)], loaded).map((item) => item.rule),
      actionlint: actionlint(tools, [rel], REPO_ROOT).map((item) => item.rule),
      zizmor: zizmor(tools, [rel], REPO_ROOT, ZIZMOR_CONFIG).map((item) => item.rule),
    };
    for (const tool of ["policy", "actionlint", "zizmor"]) {
      checks.push({ tool, seed, expected: expected[tool], reported: [...new Set(reported[tool])].sort(), ok: same(reported[tool], expected[tool]) });
    }
  }
  for (const [seed, expected] of Object.entries(EXPECTED.actions)) {
    const rel = `${SEED_DIR}/${seed}`;
    const reported = { policy: checkWorkflows([join(REPO_ROOT, rel)], loaded).map((item) => item.rule), zizmor: zizmor(tools, [rel], REPO_ROOT, ZIZMOR_CONFIG).map((item) => item.rule) };
    for (const tool of ["policy", "zizmor"]) {
      checks.push({ tool, seed, expected: expected[tool], reported: [...new Set(reported[tool])].sort(), ok: same(reported[tool], expected[tool]) });
    }
  }
  return [...checks, ...actionlintSuppressionChecks(tools)];
}

/** Semgrep writes its own .semgrepignore into the tree it scans, so it scans a private copy of the seeds. */
function semgrepSeedFindings(tools) {
  const copy = mkdtempSync(join(tmpdir(), "omega-semgrep-seeds-"));
  try {
    cpSync(join(REPO_ROOT, SEED_DIR), copy, { recursive: true });
    const expected = EXPECTED.tree.filter((check) => check.tool === "semgrep").map((check) => check.seed);
    return semgrep(tools, ["."], copy, { expected });
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

/** Tree tools: every finding under the seed directory, judged against that tool's checks. */
function treeChecks(tool, findings) {
  const mine = EXPECTED.tree.filter((check) => check.tool === tool);
  const checks = mine.map((check) => {
    const onSeed = findings.filter((item) => item.file === check.seed);
    const ids = onSeed.flatMap((item) => item.ids ?? [item.rule]);
    const missing = check.expect.filter((id) => !ids.includes(id));
    const unexpected = onSeed.filter((item) => !(check.allowPackages ?? []).includes(item.package) && !check.expect.includes(item.rule) && !(item.ids ?? []).some((id) => check.expect.includes(id)));
    return { tool, seed: check.seed, expected: check.expect, reported: [...new Set(onSeed.map((item) => item.package ? `${item.package}:${item.rule}` : item.rule))].sort(), ok: missing.length === 0 && unexpected.length === 0, missing, unexpected: unexpected.map((item) => item.rule) };
  });
  const seeds = new Set(mine.map((check) => check.seed));
  const stray = findings.filter((item) => !seeds.has(item.file));
  checks.push({ tool, seed: "(anything else under the seed directory)", expected: [], reported: stray.map((item) => `${item.file}:${item.rule}`), ok: stray.length === 0 });
  return checks;
}

export function selftest(tools, parts) {
  const drift = seedDrift();
  const checks = [{ tool: "seeds", seed: SEED_DIR, expected: ["recorded sha256 for every file"], reported: drift, ok: drift.length === 0 }];
  const dir = join(REPO_ROOT, SEED_DIR);
  if (parts.includes("workflows")) checks.push(...workflowChecks(tools));
  if (parts.includes("gitleaks")) {
    const findings = gitleaks(tools, { mode: "dir", target: dir, config: join(REPO_ROOT, "scripts/ci/security/gitleaks.toml") });
    checks.push(...treeChecks("gitleaks", findings), allowlistCheck(tools), ...allowPathChecks(tools), gitleaksNestedIgnoreCheck(tools), ...archiveChecks(tools), ...baselineChecks(tools));
  }
  if (parts.includes("osv-scanner")) {
    const lockfiles = EXPECTED.tree.filter((check) => check.tool === "osv-scanner").map((check) => (check.seed.endsWith(".txt") ? `requirements.txt:${check.seed}` : check.seed));
    checks.push(...treeChecks("osv-scanner", osvScanner(tools, lockfiles, dir)), ...osvSuppressionChecks(tools), ...osvLockfileChecks(tools));
  }
  if (parts.includes("semgrep")) checks.push(...treeChecks("semgrep", semgrepSeedFindings(tools)), ...semgrepSuppressionChecks(tools));
  return { ok: checks.every((check) => check.ok), checks };
}

function main() {
  const argv = process.argv.slice(2);
  const flags = { only: PARTS.join(",") };
  for (let i = 0; i < argv.length; i += 2) {
    const name = /^--(tools|only|out)$/.exec(argv[i])?.[1];
    if (!name || argv[i + 1] === undefined) {
      console.error(`selftest: unknown or incomplete argument ${argv[i]}`);
      process.exit(2);
    }
    flags[name] = argv[i + 1];
  }
  const parts = flags.only.split(",").filter(Boolean);
  const unknown = parts.filter((part) => !PARTS.includes(part));
  if (!flags.tools || unknown.length > 0) {
    console.error(`selftest: --tools <dir> is required${unknown.length ? `; unknown part(s) ${unknown.join(", ")}` : ""}`);
    process.exit(2);
  }
  const record = JSON.parse(readFileSync(join(resolve(flags.tools), "tools.json"), "utf8"));
  const missing = parts.flatMap((part) => NEEDS[part]).filter((name) => !record.paths[name]);
  if (missing.length > 0) {
    console.error(`selftest: ${missing.join(", ")} not installed (install.mjs)`);
    process.exit(2);
  }
  let result;
  try {
    result = selftest(record.paths, parts);
  } catch (error) {
    console.error(`selftest: a tool failed to run: ${error.message}`);
    process.exit(1);
  }
  for (const check of result.checks) {
    console.log(`${check.ok ? "ok  " : "FAIL"} ${check.tool.padEnd(11)} ${check.seed}: expected ${JSON.stringify(check.expected)} reported ${JSON.stringify(check.reported)}`);
  }
  const failed = result.checks.filter((check) => !check.ok).length;
  console.log(`selftest: ${result.checks.length - failed}/${result.checks.length} checks passed (${parts.join(", ")}; versions ${JSON.stringify(record.versions)})`);
  if (flags.out) mkdirSync(dirname(resolve(flags.out)), { recursive: true });
  if (flags.out) writeFileSync(resolve(flags.out), `${JSON.stringify({ parts, versions: record.versions, platform: record.platform, ...result }, null, 2)}\n`);
  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
