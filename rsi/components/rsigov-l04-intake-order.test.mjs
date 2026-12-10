// L04-R4 synthetic intake controls. These fixtures never use a live repository or credentials.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import childProcess from "node:child_process";
import fs, { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { createProposerProvenanceStore, proposerOriginPayload, PROPOSER_PROVENANCE_PROTOCOL } from "./proposer-provenance-store.mjs";

const root = mkdtempSync(resolve(tmpdir(), "rsigov-l04-intake-"));
const live = resolve(root, "live"), ctx = resolve(root, "ctx");
const controller = resolve(ctx, "rsi-git/controller-provenance");
const bare = resolve(ctx, "rsi-git/bare/omega.git");
const sourceLedger = resolve(ctx, "rsi-git/ledgers/source-lineage.jsonl");
const brainLedger = resolve(root, "brain/source-lineage.jsonl");
const ordinary = "rsi/components/rsigov-l04-fixture.mjs";
const originalEnvironment = process.env;
process.env = {
  PATH: originalEnvironment.PATH, HOME: resolve(root, "home"),
  OMEGA_CTX: ctx, OMEGA_BRAIN_DIR: resolve(root, "brain"), OMEGA_CORE_ROOT: root, OMEGA_LIVE_REPO: live,
  GIT_NO_LAZY_FETCH: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "commit.gpgsign", GIT_CONFIG_VALUE_0: "false",
  GIT_CONFIG_KEY_1: "init.defaultBranch", GIT_CONFIG_VALUE_1: "main",
};
after(() => { process.env = originalEnvironment; rmSync(root, { recursive: true, force: true }); });
mkdirSync(process.env.HOME, { recursive: true });
const git = (cwd, args) => childProcess.execFileSync("git", ["-C", cwd,
  "-c", "user.name=synthetic", "-c", "user.email=synthetic@example.invalid", "-c", "commit.gpgsign=false", ...args],
{ encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
function put(path, text) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); }
put(resolve(live, ordinary), 'export const strategy = 1;\nif (process.argv.includes("--selftest")) console.log("fixture-selftest:" + strategy);\n');
put(resolve(live, "rsi/runtime/omega-org.mjs"), "export const fixtureRunner = true;\n");
git(live, ["init", "--quiet"]); git(live, ["add", "--all"]); git(live, ["commit", "--quiet", "-m", "synthetic intake fixture"]);
mkdirSync(dirname(bare), { recursive: true }); git(root, ["clone", "--quiet", "--bare", live, bare]);
const base = git(live, ["rev-parse", "HEAD"]);
git(root, ["--git-dir", bare, "update-ref", "refs/heads/rsi/source/live", base]);
const matrix = await import("../runtime/rsi-git-matrix.mjs");
matrix.ensureRsiGitStore({ sourceRepo: live });
const hash = (value) => createHash("sha256").update(value).digest("hex");
const genome = { genomeId: "synthetic-clean", processGenomeId: "synthetic-clean", lineages: ["synthetic-clean"] };
const patch = [`diff --git a/${ordinary} b/${ordinary}`, `--- a/${ordinary}`, `+++ b/${ordinary}`,
  "@@ -1,2 +1,2 @@", "-export const strategy = 1;", "+export const strategy = 2;",
  ' if (process.argv.includes("--selftest")) console.log("fixture-selftest:" + strategy);', ""].join("\n");
const instant = "2026-01-01T00:00:00.000Z";
function setup(label, dryRun, named = true) {
  rmSync(controller, { recursive: true, force: true }); mkdirSync(controller, { recursive: true });
  if (named) process.env.OMEGA_MATRIX_AGENT_ID = genome.genomeId;
  else delete process.env.OMEGA_MATRIX_AGENT_ID;
  process.env.OMEGA_MATRIX_LINEAGE_ROSTER_JSON = JSON.stringify(named ? [{ agentId: genome.genomeId }] : []);
  const options = {
    diff: patch, sourceRepo: live, touchedFiles: [ordinary], proposer: "synthetic-intake", dryRun,
    rationale: "Synthetic strategy change for the intake regression fixture " + label,
    verificationPlan: "Run the synthetic selftest and compare strategy output with the base-owned regression fixture.",
    rollbackPlan: "Discard the isolated candidate and retain the fixture source.", expectedMetricDelta: "+1 fixture",
  };
  const proposalId = (dryRun ? "dry-" : "src-") + instant.replace(/[^0-9T]/g, "").slice(0, 15) + "-" + hash(patch + options.rationale + options.proposer).slice(0, 10);
  const row = { proposalId, patchHash: hash(patch), sourceBaseCommit: base, childCommit: null,
    proposerGenome: named ? genome : { genomeId: null, processGenomeId: null, lineages: [] } };
  const store = createProposerProvenanceStore(controller);
  const intakeFile = resolve(controller, ".intake-" + hash(proposalId) + ".json");
  return { options, row, store, intakeFile };
}
function snapshot(path) {
  let stat;
  try { stat = lstatSync(path); } catch (error) { if (error.code === "ENOENT") return null; throw error; }
  if (stat.isSymbolicLink()) return { link: fs.readlinkSync(path) };
  if (stat.isDirectory()) return { mode: stat.mode, mtimeMs: stat.mtimeMs,
    entries: Object.fromEntries(readdirSync(path).sort().map((name) => [name, snapshot(resolve(path, name))])) };
  return { mode: stat.mode, bytes: readFileSync(path).toString("base64") };
}
function inspectIntake(options, { failSync = false, onSelftest = () => {} } = {}) {
  const execute = childProcess.execFileSync, sync = fs.fsyncSync, RealDate = Date;
  const calls = { syntax: 0, selftest: 0, contract: 0 };
  const selftestOutput = [];
  globalThis.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [instant])); }
    static now() { return new RealDate(instant).getTime(); }
  };
  childProcess.execFileSync = function (command, args, options) {
    const selftest = command === process.execPath && args.includes("--selftest");
    if (command === process.execPath && args.includes("--check")) calls.syntax++;
    if (command === process.execPath && args.includes("--check-repo")) calls.contract++;
    if (selftest) { calls.selftest++; onSelftest(); }
    const output = execute.call(this, command, args, options);
    if (selftest) selftestOutput.push(String(output));
    return output;
  };
  if (failSync) fs.fsyncSync = () => { throw Object.assign(new Error("synthetic fsync unavailable"), { code: "EIO" }); };
  syncBuiltinESMExports();
  try { return { result: matrix.proposeSourcePatch(options), calls, selftestOutput }; }
  finally { globalThis.Date = RealDate; childProcess.execFileSync = execute; fs.fsyncSync = sync; syncBuiltinESMExports(); }
}
function refused(probe, dryRun) {
  assert.equal(probe.result.decision, dryRun ? "dry-run-fail" : "rejected");
  assert.equal(probe.result.applyOk, true, "the real nontrivial patch reached the execution boundary");
  assert.equal(probe.result.provenanceRejected, true);
  assert.match(probe.result.reason, /controller proposer provenance/);
  assert.deepEqual(probe.calls, { syntax: 0, selftest: 0, contract: 0 });
  assert.deepEqual(probe.result.syntaxChecks, []);
  assert.equal(probe.result.syntaxOk, false);
  assert.equal(probe.result.childCommit, null);
  assert.equal(probe.result.commitOk, false);
  assert.equal(probe.result.needsMatrixPromotion, false);
  assert.equal(probe.result.promotionCommand, null);
  assert.equal(Object.hasOwn(probe.result, "provenanceHeldDecision"), false);
}
function reservation(row) {
  const { proposerGenome, ...identity } = row;
  return { protocol: PROPOSER_PROVENANCE_PROTOCOL, identity, attribution: proposerGenome,
    origin: "model", recordedAt: instant };
}
const refusalCases = [
  ["anonymous", () => {}],
  ["unavailable-root", () => { rmSync(controller, { recursive: true }); writeFileSync(controller, "synthetic non-directory"); }],
  ["corrupt-final", ({ row, store }) => { store.admit(row, { observedGenome: genome }); writeFileSync(store.recordFile(row.proposalId), "{unfinished"); }],
  ["conflicting-final", ({ row, store }) => { store.admit({ ...row, patchHash: "d".repeat(64) }, { observedGenome: genome }); }],
  ["occupied-final", ({ row, store }) => { store.admit(row, { observedGenome: genome }); }],
  ["symlink-final", ({ row, store }) => {
    const outside = resolve(root, "outside-" + row.proposalId + ".json");
    writeFileSync(outside, JSON.stringify(reservation(row))); symlinkSync(outside, store.recordFile(row.proposalId));
  }],
  ["corrupt-intake", ({ intakeFile }) => { writeFileSync(intakeFile, "{unfinished"); }],
  ["conflicting-intake", ({ row, intakeFile }) => { writeFileSync(intakeFile, JSON.stringify(reservation({ ...row, patchHash: "d".repeat(64) }))); }],
  ["dangling-intake", ({ intakeFile }) => { symlinkSync(resolve(root, "absent-intake-target"), intakeFile); }],
];
for (const [name, seed] of refusalCases) {
  for (const dryRun of [false, true]) {
    test(`L04-R4-I01 ${name} dryRun=${dryRun} refuses before every candidate invocation`, () => {
      const f = setup(name, dryRun, name !== "anonymous"); seed(f);
      const before = [snapshot(controller), snapshot(sourceLedger), snapshot(brainLedger)];
      const probe = inspectIntake(f.options);
      refused(probe, dryRun);
      if (dryRun) assert.deepEqual([snapshot(controller), snapshot(sourceLedger), snapshot(brainLedger)], before);
      assert.equal(existsSync(resolve(ctx, "rsi-git/worktrees", dryRun ? "dryrun" : "source", f.row.proposalId)), false);
    });
  }
}
test("L04-R4-I02 missing dry-run store is unavailable and is not created", () => {
  const f = setup("missing", true); rmSync(controller, { recursive: true });
  refused(inspectIntake(f.options), true);
  assert.equal(existsSync(controller), false);
});
test("L04-R4-I03 durable intake write failure blocks all candidate invocations", () => {
  const f = setup("write-failure", false);
  refused(inspectIntake(f.options, { failSync: true }), false);
  assert.equal(existsSync(f.store.recordFile(f.row.proposalId)), false);
  assert.deepEqual(readdirSync(controller), [], "failed private writes leave no pending or intake records");
});
for (const dryRun of [false, true]) {
  test(`L04-R4-I04 admitted model dryRun=${dryRun} executes real selftest and contracts`, () => {
    const f = setup("positive", dryRun);
    if (!dryRun) rmSync(controller, { recursive: true }); // Normal admission may bootstrap storage.
    const before = [snapshot(controller), snapshot(sourceLedger), snapshot(brainLedger)];
    let reservationSeen = false;
    const probe = inspectIntake(f.options, { onSelftest: () => {
      if (!dryRun) {
        const intake = JSON.parse(readFileSync(f.intakeFile, "utf8"));
        assert.equal(intake.identity.childCommit, null);
        assert.equal(intake.identity.patchHash, f.row.patchHash);
        assert.deepEqual(intake.attribution, genome);
        assert.ok(f.store.context(f.row).error, "intake is not a selectable final record");
        reservationSeen = true;
      }
    } });
    assert.equal(probe.calls.syntax, 1); assert.equal(probe.calls.selftest, 1); assert.equal(probe.calls.contract, 1);
    assert.match(probe.selftestOutput[0], /fixture-selftest:2/);
    assert.equal(probe.result.syntaxOk, true, JSON.stringify(probe.result.syntaxChecks));
    assert.equal(probe.result.decision, dryRun ? "dry-run-pass" : "candidate-ready", probe.result.reason || probe.result.commitReason);
    if (dryRun) {
      assert.deepEqual([snapshot(controller), snapshot(sourceLedger), snapshot(brainLedger)], before);
      assert.equal(probe.result.childCommit, null);
    } else {
      assert.equal(reservationSeen, true);
      assert.equal(probe.result.commitOk, true);
      assert.equal(f.store.context(probe.result).record.identity.childCommit, probe.result.childCommit);
      assert.equal(matrix.sourceProposalGovernanceRefusal(probe.result), null);
    }
  });
}
test("L04-R4-I05 reservation is idempotent, observation-bound and checked again at final publication", () => {
  const f = setup("reservation-binding", false);
  const first = f.store.preflight(f.row, { observedGenome: genome });
  const before = snapshot(controller);
  assert.deepEqual(f.store.preflight(f.row, { observedGenome: genome, dryRun: true }), first);
  assert.deepEqual(snapshot(controller), before);
  assert.throws(() => f.store.preflight(f.row, { observedGenome: { ...genome, genomeId: "other" }, dryRun: true }), /observation/);
  assert.throws(() => f.store.admit({ ...f.row, patchHash: "e".repeat(64), childCommit: "b".repeat(40) }, { observedGenome: genome }), /conflict/);
  assert.equal(existsSync(f.store.recordFile(f.row.proposalId)), false);
  const final = { ...f.row, childCommit: "b".repeat(40) };
  f.store.admit(final, { observedGenome: genome });
  assert.throws(() => f.store.preflight(f.row, { observedGenome: genome, dryRun: true }), /finalized/);
  assert.deepEqual(f.store.admit(final, { observedGenome: genome }), f.store.context(final).record);
});
function unit(t, id) {
  const dir = mkdtempSync(resolve(root, "unit-")); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pair = generateKeyPairSync("ed25519"); // Ephemeral test-only material; never exported or printed.
  const keyId = "synthetic-trusted-key";
  const store = createProposerProvenanceStore(dir, { keys: new Map([[keyId, pair.publicKey]]) });
  const row = { proposalId: id, patchHash: "a".repeat(64), sourceBaseCommit: "b".repeat(40), childCommit: null, proposerGenome: null };
  const authorize = (origin) => {
    const a = { origin, operator: "synthetic-operator", reason: "synthetic approval", keyId };
    return { ...a, signature: sign(null, proposerOriginPayload(row, a), pair.privateKey).toString("base64") };
  };
  return { dir, store, row, authorize };
}
for (const origin of ["operator", "legacy"]) {
  test(`L04-R4-A01 ${origin} persists exactly the five public authorization fields`, (t) => {
    const f = unit(t, "allowlist-" + origin), authorization = f.authorize(origin);
    const record = origin === "operator" ? f.store.admit(f.row, { observedGenome: null, authorization }) : f.store.migrateLegacy(f.row, authorization);
    assert.deepEqual(record.authorization, authorization);
    const disk = JSON.parse(readFileSync(f.store.recordFile(f.row.proposalId), "utf8"));
    assert.deepEqual(Object.keys(disk.authorization).sort(), ["keyId", "operator", "origin", "reason", "signature"]);
  });
  for (const extra of ["privateKey", "passphrase", "keyPath", "unexpected"]) {
    test(`L04-R4-A02 ${origin} rejects unsigned ${extra} without persisting it`, (t) => {
      const f = unit(t, "extra-" + origin + "-" + extra), authorization = { ...f.authorize(origin), [extra]: "synthetic-only" };
      const before = snapshot(f.dir);
      const admit = () => origin === "operator" ? f.store.admit(f.row, { observedGenome: null, authorization }) : f.store.migrateLegacy(f.row, authorization);
      assert.throws(admit, /authorization/);
      assert.deepEqual(snapshot(f.dir), before);
    });
  }
}
test("L04-R4-A03 unknown accessors are rejected without reading unsigned values", (t) => {
  const f = unit(t, "accessor"), authorization = f.authorize("operator");
  let reads = 0;
  Object.defineProperty(authorization, "unexpected", { enumerable: false, get() { reads++; throw new Error("unsigned getter read"); } });
  assert.throws(() => f.store.admit(f.row, { observedGenome: null, authorization }), /authorization/);
  assert.equal(reads, 0); assert.deepEqual(readdirSync(f.dir), []);
});
test("L04-R4-A04 authenticated operator read-only preflight binds the null-child identity", (t) => {
  const f = unit(t, "signed-preflight"), authorization = f.authorize("operator"), before = snapshot(f.dir);
  const rec = f.store.preflight(f.row, { observedGenome: null, authorization, dryRun: true });
  assert.equal(rec.origin, "operator"); assert.deepEqual(snapshot(f.dir), before);
  assert.throws(() => f.store.preflight({ ...f.row, patchHash: "c".repeat(64) }, { observedGenome: null, authorization, dryRun: true }), /authorization/);
  assert.throws(() => f.store.admit({ ...f.row, childCommit: "c".repeat(40) }, { observedGenome: null, authorization }), /authorization/);
});
