// A baseline entry's `fingerprint` is a bare sha256 digest (64 lowercase hex): the sha256 of the
// identity string the adapters used to keep as the value (`<rule>:<path>:<sha256 of the match>` for
// gitleaks and Semgrep, `<package>:<advisory>` for OSV). The rule and the file have their own fields;
// in the value they put words such as "key", "token" or "secret" before a digest, which gitleaks read as
// a credential in baseline.json. These tests pin the digest: a migrated entry equals the fingerprint the
// adapter computes for the same finding, the gate refuses anything but a digest (and a `key` entry) and
// reports an unmatched digest as stale, and the migration rewrites `fingerprint` and nothing else, once.
// No scanner binary is needed here: each scanner is a stand-in that reports a value generated at run time.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gitleaks, osvScanner, semgrep } from "./adapters.mjs";
import { migrateBaseline } from "./baseline-migrate.mjs";
import { gate } from "./gate.mjs";
import { REPO_ROOT } from "./seeds.mjs";

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const DIGEST = /^[0-9a-f]{64}$/;
const MIGRATE = join(REPO_ROOT, "scripts/ci/security/baseline-migrate.mjs");
const GATE = join(REPO_ROOT, "scripts/ci/security/gate.mjs");
const NAMES_MIGRATION = /run node scripts\/ci\/security\/baseline-migrate\.mjs/;

/** A digest generated now, so no committed test value can look like a reviewed one. */
const digest = () => randomBytes(32).toString("hex");

/** The kit's file form: 2-space JSON, one final newline. */
const format = (value) => `${JSON.stringify(value, null, 2)}\n`;

/** A baseline in the previous form (each fingerprint the identity string itself), as the kit writes it. */
function legacyBaseline() {
  const entries = [
    { tool: "gitleaks", fingerprint: `generic-api-key:packages/a.ts:${digest()}`, rule: "generic-api-key", file: "packages/a.ts", reason: "a fixture digest", reviewed: "2026-10-20 r" },
    { tool: "semgrep", fingerprint: `rule.sql:packages/b.py:${digest()}`, rule: "rule.sql", file: "packages/b.py", line: 4, kind: "false-positive", reason: "read in context", reviewed: "2026-10-20 r" },
    { tool: "osv-scanner", fingerprint: "npm:x@1.0.0:GHSA-aaaa-bbbb-cccc", rule: "GHSA-aaaa-bbbb-cccc", file: "pnpm-lock.yaml", package: "npm:x@1.0.0", severity: "high", score: "7.5", reason: "accepted", owner: "someone", tracking: "the fix", accepted: "2026-10-01 accepted", expires: "2026-10-28" },
    { fingerprint: `gitleaks-rule:packages/c.ts:${digest()}`, tool: "gitleaks", rule: "gitleaks-rule", file: "packages/c.ts", reason: "fingerprint first: the rewrite keeps each entry's own field order" },
  ];
  const baseline = { schemaVersion: 1, note: "each entry's fingerprint is its identity (a top-level note is not an entry)", owners: { someone: { fingerprint: "not an entry field" } }, entries };
  return { baseline, text: format(baseline) };
}

test("the migration rewrites each fingerprint to the sha256 of its old value, in place, and nothing else", () => {
  const { baseline, text } = legacyBaseline();
  const result = migrateBaseline(text);
  const after = JSON.parse(result.text);
  assert.deepEqual({ entries: result.entries, rewritten: result.rewritten, verified: result.verified, alreadyMigrated: result.alreadyMigrated }, { entries: 4, rewritten: 4, verified: 4, alreadyMigrated: 0 });
  assert.equal(after.entries.length, baseline.entries.length, "no entry added or dropped");
  baseline.entries.forEach((before, i) => {
    const now = after.entries[i];
    assert.match(now.fingerprint, DIGEST, `entry ${i}: a bare sha256 digest`);
    assert.equal(now.fingerprint, sha256(before.fingerprint), `entry ${i}: the sha256 of the old value, with no rescan`);
    assert.deepEqual(Object.keys(now), Object.keys(before), `entry ${i}: same fields, same order`);
    for (const name of Object.keys(before)) if (name !== "fingerprint") assert.deepEqual(now[name], before[name], `entry ${i}: ${name} is untouched`);
  });
  for (const name of ["schemaVersion", "note", "owners"]) assert.deepEqual(after[name], baseline[name], `${name} is not an entry and is untouched`);
  // The file changes by exactly one line per entry: the fingerprint's.
  const old = text.split("\n");
  const now = result.text.split("\n");
  assert.equal(now.length, old.length);
  const changed = old.map((line, i) => [line, now[i]]).filter(([a, b]) => a !== b);
  assert.equal(changed.length, baseline.entries.length);
  changed.forEach(([a, b], i) => assert.equal(b, a.replace(/^(\s*"fingerprint": )".*",?$/, (_, head) => `${head}"${sha256(baseline.entries[i].fingerprint)}"${a.endsWith(",") ? "," : ""}`)));
});

test("an entry that still carries key is renamed and digested in the same step", () => {
  const { baseline } = legacyBaseline();
  const keyed = structuredClone(baseline);
  keyed.entries = keyed.entries.map((entry) => Object.fromEntries(Object.entries(entry).map(([name, value]) => [name === "fingerprint" ? "key" : name, value])));
  const result = migrateBaseline(format(keyed));
  assert.equal(result.rewritten, 4);
  assert.deepEqual(JSON.parse(result.text), JSON.parse(migrateBaseline(format(baseline)).text), "a key entry ends where a fingerprint entry does");
});

test("the migration is idempotent, rewrites only what is not yet a digest, and refuses a value it cannot place", () => {
  const { baseline, text } = legacyBaseline();
  const once = migrateBaseline(text);
  const twice = migrateBaseline(once.text);
  assert.equal(twice.text, once.text, "a migrated baseline is left byte for byte");
  assert.deepEqual({ rewritten: twice.rewritten, verified: twice.verified, alreadyMigrated: twice.alreadyMigrated }, { rewritten: 0, verified: 0, alreadyMigrated: 4 });
  // Half migrated (an interrupted or hand-merged edit): only the old values are digested.
  const half = structuredClone(baseline);
  half.entries[0].fingerprint = JSON.parse(once.text).entries[0].fingerprint;
  const mixed = migrateBaseline(format(half));
  assert.deepEqual({ rewritten: mixed.rewritten, alreadyMigrated: mixed.alreadyMigrated }, { rewritten: 3, alreadyMigrated: 1 });
  assert.equal(mixed.text, once.text, "a digest is never digested again");
  // Neither the old shape nor a digest: refused, naming the entry by position and tool, never by value.
  const refused = (mutate, pattern) => {
    const copy = structuredClone(baseline);
    mutate(copy.entries);
    assert.throws(() => migrateBaseline(format(copy)), (error) => pattern.test(error.message) && !copy.entries.some((entry) => typeof entry.fingerprint === "string" && entry.fingerprint && error.message.includes(entry.fingerprint)));
  };
  refused((entries) => { entries[0].fingerprint = "no-such-identity"; }, /entry 0 \(gitleaks\).*neither/);
  refused((entries) => { entries[0].fingerprint = `generic-api-key:packages/a.ts:${digest().slice(1)}`; }, /entry 0 \(gitleaks\).*neither/);
  refused((entries) => { entries[0].fingerprint = digest().toUpperCase(); }, /entry 0 \(gitleaks\).*neither/);
  refused((entries) => { entries[1].fingerprint = `rule.other:packages/b.py:${digest()}`; }, /entry 1 \(semgrep\).*neither/);
  refused((entries) => { entries[2].fingerprint = "npm:y@1.0.0:GHSA-aaaa-bbbb-cccc"; }, /entry 2 \(osv-scanner\).*neither/);
  refused((entries) => { entries[1].fingerprint = 7; }, /entry 1 \(semgrep\).*neither/);
  refused((entries) => { entries[0].key = entries[0].fingerprint; }, /entry 0 .*both key and fingerprint/);
  refused((entries) => { delete entries[1].fingerprint; }, /entry 1 .*no key or fingerprint/);
  refused((entries) => { entries[3].tool = "trivy"; }, /entry 3 \(trivy\).*no fingerprint recipe/);
  refused((entries) => { entries[3].tool = "constructor"; }, /entry 3 \(constructor\).*no fingerprint recipe/);
  refused((entries) => { entries[0].key = digest(); delete entries[0].fingerprint; }, /entry 0 \(gitleaks\).*key with a bare digest/);
  assert.throws(() => migrateBaseline(JSON.stringify(baseline)), /2-space JSON/, "a rewrite that would reformat the file is refused");
  assert.throws(() => migrateBaseline(format({ entries: {} })), /entries/);
});

test("the gate refuses a fingerprint that is not a digest, and a key entry, naming the entry and the migration but never the value", () => {
  const { baseline } = legacyBaseline();
  const finding = { tool: "gitleaks", rule: "r", file: "f", severity: "high", fingerprint: sha256(baseline.entries[0].fingerprint) };
  const refuses = (base, pattern) => assert.throws(() => gate([finding], base, "2026-10-20"), (error) => pattern.test(error.message) && NAMES_MIGRATION.test(error.message) && !base.entries.some((entry) => error.message.includes(entry.fingerprint ?? entry.key)));
  refuses(baseline, /baseline entry 0 \(gitleaks\) .*not a sha256 digest/);
  const migrated = JSON.parse(migrateBaseline(format(baseline)).text);
  // One old entry among migrated ones is enough to refuse the whole baseline.
  const one = structuredClone(migrated);
  one.entries[2].fingerprint = baseline.entries[2].fingerprint;
  refuses(one, /baseline entry 2 \(osv-scanner\) .*not a sha256 digest/);
  const upper = structuredClone(migrated);
  upper.entries[1].fingerprint = upper.entries[1].fingerprint.toUpperCase();
  refuses(upper, /baseline entry 1 \(semgrep\) .*not a sha256 digest/);
  const keyed = structuredClone(migrated);
  keyed.entries[3] = { key: keyed.entries[3].fingerprint, tool: "gitleaks", reason: "r" };
  refuses(keyed, /baseline entry 3 \(gitleaks\) still carries key/);
  assert.throws(() => gate([], { entries: [{ tool: "gitleaks", reason: "no identity" }] }, "2026-10-20"), /entry 0 .*fingerprint/, "an entry with no fingerprint matches nothing, so it is refused, not skipped");
});

test("a digest that matches no finding is stale, exactly as an unmatched entry was, and the floor still applies", () => {
  const { text } = legacyBaseline();
  const migrated = JSON.parse(migrateBaseline(text).text);
  const [secret, sast, advisory, other] = migrated.entries;
  const findings = [
    { tool: "gitleaks", rule: secret.rule, file: secret.file, severity: "high", fingerprint: secret.fingerprint },
    { tool: "semgrep", rule: sast.rule, file: sast.file, severity: "high", fingerprint: sast.fingerprint },
    { tool: "osv-scanner", rule: advisory.rule, ids: [advisory.rule], package: advisory.package, file: advisory.file, severity: "high", fingerprint: sha256(`${advisory.package}:${advisory.rule}`) },
    { tool: "gitleaks", rule: "generic-api-key", file: "packages/new.ts", severity: "high", fingerprint: sha256(`generic-api-key:packages/new.ts:${digest()}`) },
  ];
  const result = gate(findings, { ...migrated, scannedTools: ["gitleaks", "semgrep", "osv-scanner"] }, "2026-10-20");
  assert.deepEqual(result.accepted.map((item) => item.fingerprint), [secret.fingerprint, sast.fingerprint, advisory.fingerprint]);
  assert.deepEqual(result.blocking.map((item) => item.file), ["packages/new.ts"]);
  assert.deepEqual(result.stale.map((entry) => entry.fingerprint), [other.fingerprint]);
  assert.deepEqual(gate(findings.slice(2, 3), { ...migrated, scannedTools: [] }, "2026-10-29").expired.map((item) => item.package), ["npm:x@1.0.0"], "an expiry still applies");
  assert.deepEqual(gate([], { ...migrated, scannedTools: ["gitleaks"] }, "2026-10-20").empty, [{ tool: "gitleaks", stale: 2 }], "a scan that found nothing while digests went stale still blocks");
});

/** A stand-in scanner at `dir/name`: a shell script. */
function standIn(dir, name, body) {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

/** A one-entry baseline in the previous form, migrated. */
const migratedEntry = (entry) => JSON.parse(migrateBaseline(format({ schemaVersion: 1, entries: [entry] })).text);

test("gitleaks: a migrated entry equals the fingerprint the adapter computes for the same finding today", () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-fingerprint-gitleaks-"));
  try {
    const tree = join(dir, "tree");
    mkdirSync(join(tree, "packages"), { recursive: true });
    const secret = randomBytes(20).toString("hex"); // generated now, never committed
    const report = join(dir, "report.json");
    writeFileSync(report, JSON.stringify([{ RuleID: "generic-api-key", File: join(tree, "packages", "a.ts"), StartLine: 3, Secret: secret, Commit: "" }]));
    // Copies the prepared report to wherever it is told to write one.
    const fake = standIn(dir, "gitleaks", `while [ $# -gt 0 ]; do if [ "$1" = "--report-path" ]; then cp '${report}' "$2"; fi; shift; done\nexit 3`);
    const [finding] = gitleaks({ gitleaks: fake }, { mode: "dir", target: tree, config: join(dir, "unused.toml") });
    const old = `generic-api-key:packages/a.ts:${sha256(secret)}`;
    assert.equal(finding.fingerprint, sha256(old), "the sha256 of rule, file and the sha256 of the secret");
    assert.doesNotMatch(finding.fingerprint, /generic|packages/);
    const migrated = migratedEntry({ tool: "gitleaks", fingerprint: old, rule: "generic-api-key", file: "packages/a.ts", reason: "a fixture" });
    assert.equal(migrated.entries[0].fingerprint, finding.fingerprint);
    const result = gate([finding], { ...migrated, scannedTools: ["gitleaks"] }, "2026-10-20");
    assert.equal(result.ok, true);
    assert.equal(result.accepted.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Semgrep: a migrated entry equals the fingerprint the adapter computes for the same finding today", () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-fingerprint-semgrep-"));
  try {
    const tree = join(dir, "tree");
    mkdirSync(join(tree, "src"), { recursive: true });
    const token = randomBytes(8).toString("hex");
    writeFileSync(join(tree, "src", "a.js"), `// first\nconst q = "SELECT ${token}" +\n    user;\n// last\n`);
    const report = join(dir, "report.json");
    writeFileSync(report, JSON.stringify({ results: [{ check_id: "omega.js.sql-concat", path: "src/a.js", start: { line: 2 }, end: { line: 3 }, extra: { severity: "ERROR" } }], errors: [], paths: { scanned: ["src/a.js"] } }));
    const fake = standIn(dir, "semgrep", `cat '${report}'\nexit 1`);
    const [finding] = semgrep({ semgrep: fake, semgrepRules: join(dir, "r.yaml"), semgrepOwnRules: join(dir, "o.yaml") }, ["."], tree, { expected: ["src/a.js"] });
    // The identity the adapter kept as the value before: rule, path and the sha256 of the matched lines.
    const old = `omega.js.sql-concat:src/a.js:${sha256(`const q = "SELECT ${token}" + user;`)}`;
    assert.equal(finding.fingerprint, sha256(old));
    const migrated = migratedEntry({ tool: "semgrep", fingerprint: old, rule: "omega.js.sql-concat", file: "src/a.js", line: 2, kind: "false-positive", reason: "read in context", reviewed: "2026-10-20 r" });
    assert.equal(migrated.entries[0].fingerprint, finding.fingerprint);
    const result = gate([finding], { ...migrated, scannedTools: ["semgrep"] }, "2026-10-20");
    assert.equal(result.ok, true);
    assert.equal(result.accepted.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("OSV: a migrated entry equals the adapter's fingerprint, and still matches the advisory under an alias", () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-fingerprint-osv-"));
  try {
    const tree = join(dir, "tree");
    mkdirSync(tree, { recursive: true });
    writeFileSync(join(tree, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    const report = join(dir, "report.json");
    writeFileSync(report, JSON.stringify({ results: [{ source: { path: join(tree, "pnpm-lock.yaml") }, packages: [{ package: { ecosystem: "npm", name: "x", version: "1.0.0" }, groups: [{ ids: ["PYSEC-2026-9"], aliases: ["GHSA-aaaa-bbbb-cccc"], max_severity: "7.5" }] }] }] }));
    const fake = standIn(dir, "osv-scanner", `cat '${report}'\nexit 1`);
    const [finding] = osvScanner({ "osv-scanner": fake }, ["pnpm-lock.yaml"], tree);
    assert.equal(finding.fingerprint, sha256("npm:x@1.0.0:PYSEC-2026-9"));
    // The reviewed entry names the advisory by its GHSA alias, as the committed acceptances do.
    const migrated = migratedEntry({ tool: "osv-scanner", fingerprint: "npm:x@1.0.0:GHSA-aaaa-bbbb-cccc", rule: "GHSA-aaaa-bbbb-cccc", file: "pnpm-lock.yaml", package: "npm:x@1.0.0", reason: "accepted", expires: "2026-10-28" });
    const result = gate([finding], { ...migrated, scannedTools: ["osv-scanner"] }, "2026-10-20");
    assert.deepEqual(result.accepted.map((item) => item.package), ["npm:x@1.0.0"], "the alias is digested the same way");
    assert.deepEqual(result.stale, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the gate and migration CLIs: an old-form baseline exits 2 naming the migration; the migration prints counts only and rewrites once", () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-fingerprint-"));
  try {
    const { baseline, text } = legacyBaseline();
    const file = join(dir, "baseline.json");
    writeFileSync(file, text);
    const findings = join(dir, "scan.json");
    writeFileSync(findings, JSON.stringify({ tools: ["gitleaks"], findings: [] }));
    const values = baseline.entries.flatMap((entry) => [entry.fingerprint, sha256(entry.fingerprint)]);
    const refused = spawnSync(process.execPath, [GATE, "--findings", findings, "--baseline", file], { encoding: "utf8" });
    assert.equal(refused.status, 2, refused.stderr);
    assert.match(refused.stderr, /baseline entry 0 \(gitleaks\) .*not a sha256 digest/);
    assert.match(refused.stderr, NAMES_MIGRATION);
    const first = spawnSync(process.execPath, [MIGRATE, "--baseline", file], { encoding: "utf8" });
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /4 entries: 4 rewritten to the sha256 of the old value \(4 verified\), 0 already a digest/);
    for (const output of [refused.stdout, refused.stderr, first.stdout, first.stderr]) for (const value of values) assert.ok(!output.includes(value), "no fingerprint value, old or new, is printed");
    const migrated = readFileSync(file, "utf8");
    assert.equal(migrated, migrateBaseline(text).text);
    const second = spawnSync(process.execPath, [MIGRATE, "--baseline", file], { encoding: "utf8" });
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /4 entries: 0 rewritten to the sha256 of the old value \(0 verified\), 4 already a digest/);
    assert.equal(readFileSync(file, "utf8"), migrated, "a second run leaves the file as it was");
    const passed = spawnSync(process.execPath, [GATE, "--findings", findings, "--baseline", file], { encoding: "utf8" });
    assert.notEqual(passed.status, 2, passed.stderr);
    writeFileSync(file, text.replace(/"fingerprint": "npm:x@1\.0\.0:GHSA-aaaa-bbbb-cccc"/, '"fingerprint": "npm:x@1.0.0"'));
    const bad = spawnSync(process.execPath, [MIGRATE, "--baseline", file], { encoding: "utf8" });
    assert.equal(bad.status, 2, "a value in neither form is refused");
    assert.match(bad.stderr, /entry 2 \(osv-scanner\)/);
    assert.ok(!bad.stderr.includes("npm:x@1.0.0"), "the refusal names the entry, not its value");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the committed baseline is migrated: every fingerprint is a digest and running the migration changes nothing", () => {
  const text = readFileSync(join(REPO_ROOT, "scripts/ci/security/baseline.json"), "utf8");
  const result = migrateBaseline(text);
  assert.equal(result.rewritten, 0, "run node scripts/ci/security/baseline-migrate.mjs and commit baseline.json");
  assert.equal(result.alreadyMigrated, result.entries);
  assert.ok(result.text === text, "the committed file is already in the migrated form");
  for (const entry of JSON.parse(text).entries) assert.ok(DIGEST.test(entry.fingerprint), `${entry.tool} ${entry.rule}: a bare sha256 digest`);
});
