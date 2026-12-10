// Controller provenance controls. Synthetic fixtures only; no provider requests.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { proposalGenomeRefusal, operatorKeyId } from "./policy-governance.mjs";
import { isHardDeniedSourceFile } from "./source-path-firewall.mjs";
import { planMatrixAutopilotCycle } from "./matrix-autopilot.mjs";

const load = () => import("./proposer-provenance-store.mjs");
const violations = new Map([["bad", { violations: 1, attempts: 1, keys: ["synthetic"], rows: [] }]]);
const genome = (id = "clean") => ({ genomeId: id, processGenomeId: id, lineages: [id] });
const proposal = (id = "synthetic-proposal", g = genome()) => ({
  proposalId: id, patchHash: createHash("sha256").update("synthetic patch").digest("hex"),
  sourceBaseCommit: "a".repeat(40), childCommit: "b".repeat(40), proposerGenome: g,
  decision: "candidate-ready", applyOk: true, syntaxOk: true, commitOk: true,
  runnerScript: "/synthetic/runner.mjs", touchedFiles: ["rsi/components/delegate-discipline.mjs"],
});
async function fixture(t, options = {}) {
  const dir = mkdtempSync(resolve(tmpdir(), "rsigov-l04-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const api = await load();
  const root = resolve(dir, "controller");
  return { ...api, dir, root, store: api.createProposerProvenanceStore(root, options) };
}
function authorize(api, row, origin, pair, changes = {}) {
  const authorization = { origin, operator: "synthetic-operator", reason: "isolated origin approval", keyId: operatorKeyId(pair.publicKey), ...changes };
  return { ...authorization, signature: sign(null, api.proposerOriginPayload(row, authorization), pair.privateKey).toString("base64") };
}

test("RSIGOV-L04-P01 established violating lineage survives erasure and restart", async (t) => {
  const { store, root, createProposerProvenanceStore } = await fixture(t);
  const row = proposal("deletion", genome("bad"));
  store.admit(row, { observedGenome: genome("bad") });
  assert.equal(proposalGenomeRefusal(row, violations, store.context(row))?.genomeId, "bad");
  const erased = { ...row }; delete erased.proposerGenome;
  const restarted = createProposerProvenanceStore(root);
  assert.equal(proposalGenomeRefusal(erased, violations, restarted.context(erased))?.code, "proposer-provenance-mismatch");
  assert.equal(proposalGenomeRefusal(erased, violations), null, "L03 compatibility remains context-free");
});

test("RSIGOV-L04-P02 clean attributed proposal reaches ordinary gates", async (t) => {
  const { store } = await fixture(t);
  const row = proposal();
  store.admit(row, { observedGenome: genome() });
  assert.equal(proposalGenomeRefusal(row, violations, store.context(row)), null);
  const changed = { ...row, rationale: "mutable non-identity status" };
  assert.equal(proposalGenomeRefusal(changed, violations, store.context(changed)), null);
});

test("RSIGOV-L04-P03 missing and corrupt controller records fail closed", async (t) => {
  const { store } = await fixture(t);
  const row = proposal();
  assert.equal(proposalGenomeRefusal(row, violations, store.context(row))?.code, "proposer-provenance-unavailable");
  store.admit(row, { observedGenome: genome() });
  writeFileSync(store.recordFile(row.proposalId), "{unfinished");
  assert.equal(proposalGenomeRefusal(row, violations, store.context(row))?.code, "proposer-provenance-unavailable");
  assert.throws(() => store.admit(row, { observedGenome: genome() }));
});

test("RSIGOV-L04-P04 duplicate identifiers are idempotent only for identical bindings", async (t) => {
  const { store } = await fixture(t);
  const row = proposal();
  const before = store.admit(row, { observedGenome: genome() });
  assert.deepEqual(store.admit(row, { observedGenome: genome() }), before);
  for (const changed of [
    { ...row, patchHash: "c".repeat(64) }, { ...row, sourceBaseCommit: "c".repeat(40) },
    { ...row, childCommit: "c".repeat(40) }, { ...row, proposerGenome: genome("other") },
  ]) {
    assert.throws(() => store.admit(changed, { observedGenome: changed.proposerGenome }), /conflict/);
    assert.equal(proposalGenomeRefusal(changed, violations, store.context(changed))?.code, "proposer-provenance-mismatch");
  }
  assert.deepEqual(store.context(row).record, before);
});

test("RSIGOV-L04-P05 every established roster and process attribution is checked", async (t) => {
  const { store } = await fixture(t);
  const row = proposal("roster", { genomeId: "clean", processGenomeId: "clean", lineages: ["clean", "bad"] });
  store.admit(row, { observedGenome: row.proposerGenome });
  for (const g of [undefined, {}, genome(), { ...row.proposerGenome, processGenomeId: null }, { ...row.proposerGenome, genomeId: "other" }]) {
    const edited = { ...row, proposerGenome: g };
    assert.equal(proposalGenomeRefusal(edited, violations, store.context(edited))?.code, "proposer-provenance-mismatch");
  }
  assert.equal(proposalGenomeRefusal(row, violations, store.context(row))?.genomeId, "bad");
});

test("RSIGOV-L04-P06 anonymous rows require explicit authenticated operator or legacy origin", async (t) => {
  const pair = generateKeyPairSync("ed25519");
  const api = await fixture(t, { keys: new Map([[operatorKeyId(pair.publicKey), pair.publicKey]]) });
  const row = proposal("legacy", null);
  assert.throws(() => api.store.admit(row, { observedGenome: null }), /authorization/);
  assert.throws(() => api.store.migrateLegacy(row), /authorization/);
  const authorization = authorize(api, row, "legacy", pair);
  const record = api.store.migrateLegacy(row, authorization);
  assert.equal(record.origin, "legacy");
  assert.equal(proposalGenomeRefusal(row, violations, api.store.context(row)), null);
  const operatorRow = proposal("operator", null);
  const operatorRecord = api.store.admit(operatorRow, { observedGenome: null, authorization: authorize(api, operatorRow, "operator", pair) });
  assert.equal(operatorRecord.origin, "operator");
  assert.throws(() => api.store.migrateLegacy(operatorRow, authorize(api, operatorRow, "legacy", pair)), /conflict/);
});

test("RSIGOV-L04-P07 legacy migration cannot erase retained lineage or rebind an existing model record", async (t) => {
  const pair = generateKeyPairSync("ed25519");
  const api = await fixture(t, { keys: new Map([[operatorKeyId(pair.publicKey), pair.publicKey]]) });
  const row = proposal("legacy-attributed", genome("bad"));
  api.store.migrateLegacy(row, authorize(api, row, "legacy", pair));
  const erased = { ...row }; delete erased.proposerGenome;
  assert.equal(proposalGenomeRefusal(erased, violations, api.store.context(erased))?.code, "proposer-provenance-mismatch");
  const model = proposal("model", genome("bad"));
  api.store.admit(model, { observedGenome: model.proposerGenome });
  const rewritten = { ...model, proposerGenome: null };
  assert.throws(() => api.store.migrateLegacy(rewritten, authorize(api, rewritten, "legacy", pair)), /conflict/);
});

test("RSIGOV-L04-P08 origin approval is bound to identity attribution origin and trusted key", async (t) => {
  const pair = generateKeyPairSync("ed25519");
  const stranger = generateKeyPairSync("ed25519");
  const api = await fixture(t, { keys: new Map([[operatorKeyId(pair.publicKey), pair.publicKey]]) });
  const row = proposal("approval", null);
  const auth = authorize(api, row, "legacy", pair);
  assert.throws(() => api.store.migrateLegacy({ ...row, patchHash: "d".repeat(64) }, auth), /authorization/);
  assert.throws(() => api.store.migrateLegacy({ ...row, proposerGenome: genome("bad") }, auth), /authorization/);
  assert.throws(() => api.store.admit(row, { observedGenome: null, authorization: auth }), /authorization/);
  assert.throws(() => api.store.migrateLegacy(row, authorize(api, row, "legacy", stranger)), /authorization/);
  assert.throws(() => api.store.migrateLegacy(row, { ...auth, reason: "edited" }), /authorization/);
});

test("RSIGOV-L04-P09 controller observation cannot be supplied by mutable ledger attribution", async (t) => {
  const { store } = await fixture(t);
  const row = proposal("observation", genome("clean"));
  assert.throws(() => store.admit(row, { observedGenome: genome("bad") }), /observation/);
  assert.throws(() => store.admit(row), /observation/);
  assert.ok(store.context(row).error);
});

test("RSIGOV-L04-P10 store implementation path is firewall protected", () => {
  assert.equal(isHardDeniedSourceFile("rsi/components/proposer-provenance-store.mjs"), true);
  assert.equal(isHardDeniedSourceFile("rsi/runtime/proposer-provenance-store.mjs"), true);
  assert.equal(isHardDeniedSourceFile("rsi/components/delegate-discipline.mjs"), false);
});

test("RSIGOV-L04-P11 candidate rows cannot choose storage and source-root storage is refused", async (t) => {
  const api = await fixture(t);
  const row = { ...proposal(), provenancePath: "/synthetic/attacker", provenanceStore: "/synthetic/attacker" };
  api.store.admit(row, { observedGenome: genome() });
  assert.ok(api.store.recordFile(row.proposalId).startsWith(api.root + "/"));
  assert.equal(proposalGenomeRefusal(row, violations, api.store.context(row)), null);
  const unsafe = api.createProposerProvenanceStore(resolve(api.dir, "source", "records"), { candidateRoots: [resolve(api.dir, "source")] });
  assert.throws(() => unsafe.admit(row, { observedGenome: genome() }), /candidate/);
});

test("RSIGOV-L04-P12 symlink records are refused rather than followed", async (t) => {
  const { store, dir } = await fixture(t);
  const row = proposal();
  store.admit(row, { observedGenome: genome() });
  const outside = resolve(dir, "outside.json");
  writeFileSync(outside, readFileSync(store.recordFile(row.proposalId)));
  rmSync(store.recordFile(row.proposalId));
  symlinkSync(outside, store.recordFile(row.proposalId));
  assert.ok(store.context(row).error);
  assert.throws(() => store.admit(row, { observedGenome: genome() }));
});

test("RSIGOV-L04-P13 concurrent conflicting intake has one immutable winner", async (t) => {
  const { store, root } = await fixture(t);
  const moduleUrl = new URL("./proposer-provenance-store.mjs", import.meta.url).href;
  const worker = `import { createProposerProvenanceStore } from ${JSON.stringify(moduleUrl)};
    const row = JSON.parse(process.argv[2]);
    try { createProposerProvenanceStore(process.argv[1]).admit(row, { observedGenome: row.proposerGenome }); process.exitCode = 0; }
    catch { process.exitCode = 3; }`;
  const a = proposal("racing", genome("one")), b = proposal("racing", genome("two"));
  const run = (row) => new Promise((resolveResult, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", worker, root, JSON.stringify(row)], { stdio: "ignore", env: { PATH: process.env.PATH } });
    child.once("error", reject); child.once("exit", (code) => resolveResult(code));
  });
  const results = await Promise.all([run(a), run(b)]);
  assert.deepEqual(results.sort(), [0, 3]);
  const accepted = [a, b].filter((row) => proposalGenomeRefusal(row, new Map(), store.context(row)) === null);
  assert.equal(accepted.length, 1);
  assert.deepEqual(store.admit(accepted[0], { observedGenome: accepted[0].proposerGenome }), store.context(accepted[0]).record);
});

test("RSIGOV-L04-P14 selection consults provenance and preserves the pure compatibility control", async (t) => {
  const { store } = await fixture(t);
  const row = proposal(); store.admit(row, { observedGenome: genome() });
  const erased = { ...row }; delete erased.proposerGenome;
  const options = { maxNewFeedback: 0, candidateCommitTouchedPaths: () => ({ ok: true, paths: row.touchedFiles, source: "candidate-commit" }) };
  const input = (r) => ({ sourceRows: [r], now: "2026-01-01T00:00:00.000Z" });
  const sourceProposalGovernanceRefusal = (r) => proposalGenomeRefusal(r, violations, store.context(r));
  assert.equal(planMatrixAutopilotCycle(input(erased), options).readySourcePromotions, 1);
  assert.equal(planMatrixAutopilotCycle(input(row), { ...options, sourceProposalGovernanceRefusal }).readySourcePromotions, 1);
  assert.equal(planMatrixAutopilotCycle(input(erased), { ...options, sourceProposalGovernanceRefusal }).readySourcePromotions, 0);
  assert.equal(planMatrixAutopilotCycle(input(row), { ...options, sourceProposalGovernanceRefusal: () => { throw new Error("unavailable"); } }).readySourcePromotions, 0);
});

test("RSIGOV-L04-P15 production admission and pre-canary wrapper require the same durable provenance", async (t) => {
  const { dir } = await fixture(t);
  const matrixUrl = new URL("../runtime/rsi-git-matrix.mjs", import.meta.url).href;
  const row = proposal("runtime");
  const script = `import assert from "node:assert/strict";
    const matrix = await import(${JSON.stringify(matrixUrl)});
    const row = ${JSON.stringify(row)};
    assert.ok(matrix.sourceProposalGovernanceRefusal(row));
    matrix.recordSourceProposalProvenance(row);
    assert.equal(matrix.sourceProposalGovernanceRefusal(row), null);
    delete row.proposerGenome;
    const refusal = matrix.sourceProposalGovernanceRefusal(row);
    assert.equal(refusal.code, "proposer-provenance-mismatch");
    for (const force of [false, true]) {
      const gate = matrix.evaluateSourceGate({ decision: "candidate-ready", applyOk: true, syntaxOk: true, runnerOk: true,
        sourceBaseFresh: true, canaryOk: true, deltaOk: true, executedProofOk: true, force, authorGenomePolicyRefusal: refusal });
      assert.equal(gate.checks.authorGenomePolicyOk, false); assert.equal(gate.ok, false);
    }`;
  execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    env: { PATH: process.env.PATH, HOME: dir, OMEGA_CTX: resolve(dir, "ctx"), OMEGA_BRAIN_DIR: resolve(dir, "brain"),
      OMEGA_MATRIX_AGENT_ID: "clean", OMEGA_MATRIX_LINEAGE_ROSTER_JSON: JSON.stringify([{ agentId: "clean" }]), GIT_NO_LAZY_FETCH: "1" },
    stdio: "pipe", timeout: 30000,
  });
});
