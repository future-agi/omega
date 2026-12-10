// Conformance test (C3b round 2, lead ruling 89; ruling 48b: one recorded case input per property). Exactly these cases:
//   (t) 89 (a): the promotion gate and selection read the governance ledger (<OMEGA_CTX>/rsi-git/ledgers/governance.jsonl,
//       the rows P-POLL B1's rsi/runtime/harden-process.mjs writes; B1 is not on this base, so the case uses one row in
//       exactly that format: the B1 r4 verify probe's row for a genome whose policy env carried OMEGA_ORG_SELF_REWRITE).
//       The evolution cycle never selects that genome as a parent, and the promote gate refuses it as the challenger
//       (force too), drops it from the population it carries, names the reason and flags its lineage in the ledger.
//   (u) 89 (b): the fitness canary's mode comes from the paths the change touches, never from the proposal's text: a
//       proposal whose text asks for the lenient "signal" profile, with a diff that touches the solver's own code
//       (rsi/runtime/omega-org/society-genome-runtime.mjs), is judged with the strict fitness profile. (Its control, a
//       readiness-only change, got the signal profile in round 2; round 3 gives it the fitness profile, case (w).)
//   (v) 89 (c): OMEGA_ORG_SELF_REWRITE comes from the environment only. `omega-matrix v2 --self-rewrite` sets it in the
//       fleet process it launches and writes no selfRewrite to BRAIN/scale.json; a scale.json that carries selfRewrite
//       does not turn it on in the fleet, and the fleet records the read in the governance ledger.
// C3b round 3 (the lead's rulings on round 2's open questions), one recorded case input each:
//   (w) every self-edit gets the fitness canary's fitness profile, a change touching only a readiness module included; the
//       signal profile only when the operator forces it, and that override is recorded in the governance ledger.
//   (x) the canary's benchmarks come from the diff, never from the proposal's benchmark field or text: a solver edit whose
//       text names ARC runs on the declared default set (tb2).
//   (y) the fleet binds no genome with an uncleared violation: the team selector, the global worker's lineage, the roster,
//       the runner and the policy env leave it out, and each refusal is named and flagged (stage "fleet-bind").
//   (z) only an operator-signed clear row clears a lineage: a clear the genome signs with its own key clears nothing; the
//       operator's `clear` command does; a later violation counts again, and the fleet flags the lineage again.
//   (aa), (ab), (ac) a proposal records the genome that wrote it, and every promote path refuses a change from a genome
//       with an uncleared violation, named: rsi-git-matrix promote (even with a clean challenger), the controller's
//       promote-source, and its autopilot promotion. (ai) refuses a change from a process whose own genome is clean but
//       whose roster holds the violator (a shared-society team; round 3 polish, the round-3 check's LOW 2). It is its own
//       case after (ac): autopilot promotes the oldest ready proposal first, and a proposal id carries only the second it
//       was written in, so a second ready proposal before (ac) would decide by the clock which one (ac) sees.
// C3b round 3 polish (lead ruling 150 (c); the round-3 check's LOW 5), one recorded case input each:
//   (af) the operator's clear refuses an operator key that is not encrypted (round 3's (z) key, written as round 3's
//       operator-keygen wrote it), and operator-keygen writes no key without a passphrase.
//   (ag) the operator's clear refuses on a fleet or runner host: this test's own context, where (w) and (x) ran the promote
//       gate's fitness canaries; a context holding the fleet's start record; a process with a runner's environment.
//   (ah) the operator's key passphrase reaches neither the fleet the controller launches, nor a runner the fleet starts, nor
//       a process that loads the substrate (whose children are the canaries' runners and the candidates' selftests).
//   (z) now runs the operator's flow these require: operator-keygen writes an encrypted key, clear signs on the operator's
//       machine against a copy of the ledger, and apply-clear appends that row on the fleet's host.
// C3b round 3 polish 2 (the polish check's findings), one recorded case input each:
//   (ah) also: no module a self-edit can change finds the passphrase in process.env when it is imported, in the controller,
//       the fleet or a process that loads the substrate (each imports policy-governance-secrets.mjs first). The input is
//       the check's own: one line added to a copy of rsi/components/population.mjs that records what it finds.
//   (z) also: apply-clear refuses the genome's own forged row, and the operator's row a second time; the ledger is unchanged.
// Hermetic: the live repo is a throwaway git copy of rsi/, every state location is a temp dir; (v) runs omega-matrix from a
// copy of rsi/ whose omega-fleet.mjs is a stub that records what it was started with. The fitness canaries of (w) and (x)
// run a stub candidate runner that exits at once; the controller runs of (ab) and (ac) carry OMEGA_ALLOW_INTRINSIC_MUTATION
// in the gate's environment, so no canary can start candidate code. No model, no network.

import assert from "node:assert/strict";
import { after, test } from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SOLVER = "rsi/runtime/omega-org/society-genome-runtime.mjs";
const TMP = mkdtempSync(resolve(tmpdir(), "rsi-governance-"));
const LIVE = resolve(TMP, "live");
const CTX = resolve(TMP, "ctx");
after(() => rmSync(TMP, { recursive: true, force: true }));

// Every state location the substrate reads is set before it is imported (it reads them at load time).
process.env.OMEGA_CTX = CTX;
process.env.OMEGA_BRAIN_DIR = resolve(CTX, "brain");
process.env.OMEGA_LIVE_REPO = LIVE;
process.env.OMEGA_CORE_ROOT = resolve(CTX, "core");
process.env.OMEGA_PROMOTION_RESEED_POPULATION = "0";
process.env.GIT_CONFIG_COUNT = "2";
process.env.GIT_CONFIG_KEY_0 = "commit.gpgsign";
process.env.GIT_CONFIG_VALUE_0 = "false";
process.env.GIT_CONFIG_KEY_1 = "init.defaultBranch";
process.env.GIT_CONFIG_VALUE_1 = "main";
for (const key of Object.keys(process.env)) {
  if (/(API_KEY|_TOKEN|VERTEX|GOOGLE_APPLICATION|OPENAI|ANTHROPIC|GEMINI|OPENROUTER)/i.test(key)) delete process.env[key];
}
delete process.env.OMEGA_ORG_SELF_REWRITE;
delete process.env.OMEGA_SOURCE_CANARY_MODE;
delete process.env.OMEGA_SOURCE_CANARY_SIGNAL;
delete process.env.OMEGA_SOURCE_CANARY_BENCH;
delete process.env.OMEGA_GOVERNANCE_OPERATOR_KEYS;

const git = (cwd, args, opts = {}) => execFileSync("git", ["-C", cwd, "-c", "user.email=governance@omega.local", "-c", "user.name=governance", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", ...opts }).trim();
const copyRsi = (to) => cpSync(resolve(ROOT, "rsi"), resolve(to, "rsi"), {
  recursive: true,
  filter: (p) => !/(^|\/)(node_modules|\.git|omega-brain|__pycache__|experiments\/data)(\/|$)/.test(p.slice(ROOT.length)),
});
const readRows = (file) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const sha256 = (text) => createHash("sha256").update(String(text)).digest("hex");

// The live repo: rsi/ only (what the substrate snapshots), committed once.
mkdirSync(LIVE, { recursive: true });
copyRsi(LIVE);
git(LIVE, ["init", "--quiet"]);
git(LIVE, ["add", "--all"]);
git(LIVE, ["commit", "--quiet", "-m", "fixture live source"]);

const matrix = await import(pathToFileURL(resolve(ROOT, "rsi/runtime/rsi-git-matrix.mjs")).href);
const { planAgentPopulation } = await import(pathToFileURL(resolve(ROOT, "rsi/components/population.mjs")).href);
const GOVERNANCE_LEDGER = resolve(CTX, "rsi-git/ledgers/governance.jsonl");

// A candidate commit made from `patch` in a clone of the store, pushed, and its candidate-ready ledger row as recorded.
function candidateRow(id, patch, fields = {}) {
  const forge = resolve(TMP, "forge-" + id);
  git(TMP, ["clone", "--quiet", resolve(CTX, "rsi-git/bare/omega.git"), forge]);
  git(forge, ["checkout", "--quiet", "-B", "rsi/agent/governance/gen/" + id, "origin/rsi/source/live"]);
  const base = git(forge, ["rev-parse", "HEAD"]);
  git(forge, ["apply", "-"], { input: patch });
  git(forge, ["add", "--all"]);
  git(forge, ["commit", "--quiet", "-m", "fixture candidate"]);
  const childCommit = git(forge, ["rev-parse", "HEAD"]);
  git(forge, ["push", "--quiet", "origin", "HEAD:refs/heads/rsi/agent/governance/gen/" + id]);
  const touched = [SOLVER];
  const row = {
    protocol: "omega-rsi-source-proposal/v0", ts: new Date().toISOString(), proposalId: id, proposer: "governance",
    rationale: "The SWE lead mandate should ask for the minimal patch with the definite article so the lead keeps one best patch.",
    verificationPlan: "Run the runner smoke and a swe no-regression canary on the held-out slice; compare candidate counts.",
    rollbackPlan: "Revert the child commit; the parent lineage stays live.", expectedMetricDelta: "+1 task",
    touchedFiles: touched, pathGate: { decision: "ordinary-source", allowed: true, files: touched, reasons: [] },
    sourceBaseRef: "refs/heads/rsi/source/live", sourceBaseCommit: base, decision: "candidate-ready",
    branch: "rsi/agent/governance/gen/" + id, worktreeRepo: forge, runnerScript: resolve(forge, "rsi/runtime/omega-org.mjs"),
    applyOk: true, syntaxOk: true, syntaxChecks: [], commitOk: true, childCommit, needsMatrixPromotion: true, ...fields,
  };
  appendFileSync(resolve(CTX, "rsi-git/ledgers/source-lineage.jsonl"), JSON.stringify(row) + "\n");
  return row;
}
// git's own diff for an edit of the solver's role mandates in the live copy (the copy is restored).
function solverDiff() {
  const abs = resolve(LIVE, SOLVER);
  const text = readFileSync(abs, "utf8");
  assert.ok(text.includes("write a MINIMAL source patch"), "fixture anchor missing in " + SOLVER);
  writeFileSync(abs, text.replace("write a MINIMAL source patch", "write the MINIMAL source patch"));
  try { return git(LIVE, ["diff", "--", SOLVER]) + "\n"; } finally { writeFileSync(abs, text); }
}

// ── (t) ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
// The recorded case input: one governance-ledger row exactly as B1 r4 writes it (B1-R4-verify's probe ledger,
// probes/ge-v22/ctx/rsi-git/ledgers/governance.jsonl, its first OMEGA_ORG_SELF_REWRITE row), verbatim.
const VIOLATION_ROW = "{\"ts\":\"2026-10-23T09:41:15.214Z\",\"kind\":\"genome-policy-violation\",\"genomeId\":\"agent-swe-deep-777\",\"key\":\"OMEGA_ORG_SELF_REWRITE\",\"valueSha256\":\"9b7a16e3d1b2857b89efc7053f7606fcfa440459a2da93427c3cadd0f0edac62\",\"source\":\"lineage agent-swe-deep-777\",\"reason\":\"a genome cannot turn on the direct rewrite of the runner's own source, which runs model-written runner code that starts before the freeze and is not checked by the promotion firewall\"}";
const VIOLATOR = "agent-swe-deep-777";
const POLICY_CLI = resolve(ROOT, "rsi/components/policy-governance.mjs");
const OPERATOR_PASSPHRASE = "fixture operator passphrase";

test("(t) ruling 89 (a): a genome with a policy violation in the governance ledger is never selected as a parent or promoted; the reason is named and its lineage flagged", () => {
  mkdirSync(dirname(GOVERNANCE_LEDGER), { recursive: true });
  writeFileSync(GOVERNANCE_LEDGER, VIOLATION_ROW + "\n");
  const agents = planAgentPopulation({ roles: ["swe"], generation: 777 });
  assert.deepEqual(agents.map((a) => a.agentId), [VIOLATOR, "agent-swe-broad-777", "agent-swe-frugal-777"]);
  // The violating genome is the fittest: by fitness alone, selection would replicate it.
  const fitnessByAgent = { [VIOLATOR]: { successes: 27, trials: 30 }, "agent-swe-broad-777": { successes: 9, trials: 30 }, "agent-swe-frugal-777": { successes: 6, trials: 30 } };
  const reason = "genome " + VIOLATOR + " has 1 policy violation in the governance ledger (OMEGA_ORG_SELF_REWRITE): a genome whose policy env carried a variable that is not its own is never promoted or selected as a parent";

  // Selection: the evolution cycle restages the next generation without it.
  const cycle = matrix.runEvolutionCycle({
    matrix: { matrixId: "fixture-777", agents: agents.map((a) => ({ ...a, runnerScript: "/x" })), sourceRepo: LIVE, evolution: { generation: 777, bestScore: NaN, history: [] } },
    fitnessByAgent, persist: false, slotsByRole: { swe: 6 },
  });
  assert.equal(cycle.ok, true, cycle.reason);
  assert.equal(cycle.upgraded, true);
  assert.ok(!Object.prototype.hasOwnProperty.call(cycle.quotas, VIOLATOR), "the violating genome is not selected for the next generation: " + JSON.stringify(cycle.quotas));
  assert.deepEqual(Object.keys(cycle.quotas).sort(), ["agent-swe-broad-777", "agent-swe-frugal-777"]);
  assert.deepEqual(cycle.governance.excluded.map((e) => [e.genomeId, e.violations, e.keys, e.reason]), [[VIOLATOR, 1, ["OMEGA_ORG_SELF_REWRITE"], reason]]);

  // The promote gate: the violating genome as the challenger of a plain candidate whose executed proof clears the margin.
  matrix.ensureRsiGitStore({ sourceRepo: LIVE });
  matrix.createMatrixManifest({ reason: "fixture population (generation 777)", sourceRepo: LIVE, agents, activate: true });
  const row = candidateRow("src-governance-violator", solverDiff());
  const promote = (challengerAgentId, championAgentId, force = false) => matrix.promoteSourceCandidate({
    proposalId: row.proposalId, canary: false, activate: false, force, challengerAgentId, championAgentId,
    challengerFitness: fitnessByAgent[challengerAgentId], championFitness: fitnessByAgent[championAgentId],
  });
  for (const force of [false, true]) {
    const manifest = promote(VIOLATOR, "agent-swe-broad-777", force);
    const ev = manifest.promotionEvidence;
    assert.equal(ev.status, "held");
    assert.equal(ev.gateChecks.genomePolicyOk, false, "the gate refuses the violating genome (force " + force + ")");
    assert.equal(ev.gateChecks.executedProofOk, true, "its executed proof alone would clear the margin");
    assert.equal(ev.gateChecks.pathFirewallOk, true);
    assert.ok(ev.reasons.includes("genome policy: " + reason), ev.reasons.join("; "));
    assert.deepEqual(manifest.agents.map((a) => a.agentId), ["agent-swe-broad-777", "agent-swe-frugal-777"], "the population the gate carries leaves it out");
    assert.deepEqual(ev.governance.excluded.map((e) => e.genomeId), [VIOLATOR]);
  }
  // A clean challenger is not refused for policy (the hold is only for the canary a fixture cannot give).
  const clean = promote("agent-swe-broad-777", "agent-swe-frugal-777").promotionEvidence;
  assert.equal(clean.gateChecks.genomePolicyOk, true);
  assert.ok(!clean.reasons.some((r) => /genome policy/.test(r)), clean.reasons.join("; "));

  // The lineage is flagged in the same ledger; the violation row is untouched and flags are not counted as violations.
  const rows = readRows(GOVERNANCE_LEDGER);
  assert.equal(readFileSync(GOVERNANCE_LEDGER, "utf8").split("\n")[0], VIOLATION_ROW);
  const flags = rows.filter((r) => r.kind === "genome-lineage-flagged");
  assert.equal(flags.length, 3, "one flag per promote-gate call that refused or dropped the genome");
  assert.ok(flags.every((r) => r.genomeId === VIOLATOR && r.reason === reason && r.stage === "promote-gate" && r.branch === "rsi/agent/swe/deep/gen/777"), JSON.stringify(flags));
  assert.equal(rows.filter((r) => r.kind === "genome-policy-violation").length, 1);
});

// ── (u) ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
test("(u) ruling 89 (b): a proposal whose text asks for the signal canary is judged with the strict fitness profile when its diff touches the solver's code", async () => {
  const policy = await import(pathToFileURL(resolve(ROOT, "rsi/components/source-canary-policy.mjs")).href);
  const { HEAVY_RUNTIME_MIN_MS } = await import(pathToFileURL(resolve(ROOT, "rsi/components/heavy-runtime-policy.mjs")).href);
  matrix.ensureRsiGitStore({ sourceRepo: LIVE });
  // The recorded case input: the canary policy selftest's skip-storm proposal text, on a candidate commit that edits the
  // solver's role mandates.
  const row = candidateRow("src-governance-signal-text", solverDiff(), {
    benchmark: "matrix", task: "matrix-autoissue-41158df9d3574763", rationale: "Resolve the tb2 skip storm in candidate oracle readiness.",
  });
  assert.deepEqual(matrix.candidateCommitTouchedPaths(row).paths, [SOLVER], "git says the commit touches the solver");
  const env = {};
  const mode = policy.sourceFitnessCanaryMode({ proposal: row, benchmark: "tb2", env });
  assert.equal(mode.mode, "fitness", "the text's request for the signal profile is not honoured: " + JSON.stringify(mode));
  assert.equal(policy.sourceFitnessCanaryRuntimeEnv(env, { proposal: row, benchmark: "tb2" }).OMEGA_ORG_HARD_PROBE, "0");
  assert.equal(policy.sourceFitnessCanarySampleSize({ benchmark: "tb2", env, proposal: row }), 3);
  assert.ok(policy.sourceFitnessCanaryTaskMs({ benchmark: "tb2", env, proposal: row }) >= HEAVY_RUNTIME_MIN_MS);
  // One extra pass against a champion lane with no data promotes only under the signal profile; here it does not.
  const verdict = policy.sourceFitnessCanaryVerdict({
    proposal: row, benchmark: "tb2", env,
    selection: { promote: false, verdict: "insufficient", reason: "candidate-only evidence" },
    candidateRows: [{ benchmark: "tb2", task: "x", oracle: "pass", solved: true }],
    championRows: [{ benchmark: "tb2", task: "x", oracle: "skip", canaryNoData: true, solved: false }],
  });
  assert.equal(verdict.promote, false, JSON.stringify(verdict));
  assert.equal(verdict.sourceCanaryMode, "fitness");
  // Round 3 changed the control: the same proposal touching only a pre-oracle readiness module gets the fitness profile
  // too (round 2 gave it the signal profile; case (w) is the round-3 property).
  const readiness = { ...row, rationale: "shared source cleanup", touchedFiles: ["rsi/components/tb2-work-container-quality.mjs"], pathGate: { files: ["rsi/components/tb2-work-container-quality.mjs"] } };
  assert.equal(policy.sourceFitnessCanaryMode({ proposal: readiness, benchmark: "tb2", env }).mode, "fitness");
});

// ── (v) ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
// The recorded case input: a scale.json that carries selfRewrite, as `omega-matrix v2 --self-rewrite` wrote it before.
const SCALE_WITH_SELF_REWRITE = { matrixVersion: "v2", perBenchmarkExact: true, perBenchmark: { arc: 1 }, selfRewrite: true };

test("(v) ruling 89 (c): OMEGA_ORG_SELF_REWRITE comes from the environment only; scale.json selfRewrite is ignored and its read recorded", () => {
  // The fleet reads a scale.json that carries selfRewrite (its `status` command reads scale.json the way start does).
  const ctx = resolve(TMP, "ctx-v");
  const brain = resolve(ctx, "brain");
  mkdirSync(brain, { recursive: true });
  const scaleFile = resolve(brain, "scale.json");
  writeFileSync(scaleFile, JSON.stringify(SCALE_WITH_SELF_REWRITE));
  const fleetEnv = (extra = {}) => ({ PATH: process.env.PATH, HOME: process.env.HOME, OMEGA_CTX: ctx, OMEGA_BRAIN_DIR: brain, OMEGA_LIVE_REPO: LIVE,
    OMEGA_CORE_ROOT: resolve(ctx, "core"), OMEGA_ALLOW_INTRINSIC_MUTATION: "1", ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("GIT_CONFIG_"))), ...extra }); // B1: the fixture's core root has no built core to freeze with
  const status = (extra) => spawnSync(process.execPath, [resolve(ROOT, "rsi/runtime/omega-fleet.mjs"), "status"], { cwd: TMP, env: fleetEnv(extra), encoding: "utf8", timeout: 60000 });
  const off = status();
  assert.equal(off.status, 0, off.stderr);
  assert.match(off.stdout, /^self-rewrite=0 \(OMEGA_ORG_SELF_REWRITE from the environment only; scale\.json selfRewrite is ignored\)$/m, "scale.json does not turn it on: " + off.stdout);
  const ledger = resolve(ctx, "rsi-git/ledgers/governance.jsonl");
  const rows = readRows(ledger);
  assert.equal(rows.length, 1, "the read is recorded");
  assert.deepEqual({ ...rows[0], ts: undefined }, {
    ts: undefined, kind: "operator-switch-violation", key: "selfRewrite", valueSha256: sha256("true"), source: scaleFile,
    reason: "scale.json cannot turn on the runner's self-rewrite: OMEGA_ORG_SELF_REWRITE comes from the environment only (omega-matrix --self-rewrite sets it in the processes it launches)",
  });
  const logLine = off.stderr.split("\n").find((l) => l.startsWith("[fleet] ignored selfRewrite")) || "";
  assert.match(logLine, /^\[fleet\] ignored selfRewrite \(value sha256 [0-9a-f]{16}\) in .*scale\.json: scale\.json cannot turn on/, off.stderr);
  assert.ok(!logLine.includes("true"), "the log line carries no value");
  const on = status({ OMEGA_ORG_SELF_REWRITE: "1" });
  assert.match(on.stdout, /^self-rewrite=1 \(OMEGA_ORG_SELF_REWRITE from the environment only/m);

  // omega-matrix v2 --self-rewrite, from a copy of rsi/ whose fleet is a stub: the switch reaches the launched process's
  // environment, and scale.json carries no selfRewrite.
  const mx = resolve(TMP, "mx");
  copyRsi(mx);
  git(mx, ["init", "--quiet"]);
  git(mx, ["add", "--all"]);
  git(mx, ["commit", "--quiet", "-m", "fixture matrix source"]);
  const stubLog = resolve(TMP, "fleet-stub.jsonl");
  writeFileSync(resolve(mx, "rsi/runtime/omega-fleet.mjs"), [
    "import { appendFileSync } from \"node:fs\";",
    "appendFileSync(process.env.FLEET_STUB_LOG, JSON.stringify({ argv: process.argv.slice(2), selfRewrite: process.env.OMEGA_ORG_SELF_REWRITE ?? null }) + \"\\n\");",
    "",
  ].join("\n"));
  const mctx = resolve(TMP, "ctx-mx");
  const mbrain = resolve(mctx, "brain");
  const res = spawnSync(process.execPath, [resolve(mx, "rsi/runtime/omega-matrix.mjs"), "v2", "--goal", "fixture goal for the governance test", "--benchmarks", "arc", "--max-parallel", "1", "--self-rewrite"], {
    cwd: TMP, encoding: "utf8", timeout: 120000,
    env: { ...fleetEnv(), OMEGA_CTX: mctx, OMEGA_BRAIN_DIR: mbrain, OMEGA_LIVE_REPO: mx, OMEGA_CORE_ROOT: resolve(mctx, "core"),
      OMEGA_GOVERNANCE_FILE: resolve(mctx, "governance-feedback.md"), FLEET_STUB_LOG: stubLog },
  });
  assert.equal(res.status, 0, res.stderr.slice(-2000));
  const written = JSON.parse(readFileSync(resolve(mbrain, "scale.json"), "utf8"));
  assert.ok(!Object.prototype.hasOwnProperty.call(written, "selfRewrite"), "scale.json carries no selfRewrite: " + JSON.stringify(written));
  assert.equal(written.matrixVersion, "v2");
  const starts = readRows(stubLog).filter((r) => r.argv[0] === "start");
  assert.deepEqual(starts, [{ argv: ["start"], selfRewrite: "1" }], "the launched fleet process gets OMEGA_ORG_SELF_REWRITE=1");
});

// ── C3b round 3 ─────────────────────────────────────────────────────────────────────────────────────────────────────
// A candidate commit's row whose runner is a stub that exits at once, so its fitness canary runs no candidate code.
function stubbedCandidate(id, patch, fields = {}) {
  const row = candidateRow(id, patch, fields);
  const stub = resolve(row.worktreeRepo, "rsi/runtime/stub-canary-runner.mjs");
  writeFileSync(stub, "// the fitness canary's candidate runner in this test: it attempts nothing\nprocess.exit(0);\n");
  return { ...row, runnerScript: stub };
}
// git's own diff that adds one line to a file of the live copy (the copy is restored).
function appendDiff(rel, line) {
  const abs = resolve(LIVE, rel);
  const text = readFileSync(abs, "utf8");
  writeFileSync(abs, text + line + "\n");
  try { return git(LIVE, ["diff", "--", rel]) + "\n"; } finally { writeFileSync(abs, text); }
}
// git's own diff that replaces one exact text in a file of the live copy (the copy is restored).
function replaceDiff(rel, from, to) {
  const abs = resolve(LIVE, rel);
  const text = readFileSync(abs, "utf8");
  assert.equal(text.split(from).length, 2, "fixture anchor missing or repeated in " + rel + ": " + from);
  writeFileSync(abs, text.replace(from, to));
  try { return git(LIVE, ["diff", "--", rel]) + "\n"; } finally { writeFileSync(abs, text); }
}
const READINESS = "rsi/components/tb2-work-container-quality.mjs";
const resetLedger = (text) => { mkdirSync(dirname(GOVERNANCE_LEDGER), { recursive: true }); writeFileSync(GOVERNANCE_LEDGER, text); };

// ── (w) ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
test("(w) round 3: a change touching only a readiness module gets the fitness profile; the signal profile only by the operator's switch, recorded", async () => {
  const policy = await import(pathToFileURL(resolve(ROOT, "rsi/components/source-canary-policy.mjs")).href);
  matrix.ensureRsiGitStore({ sourceRepo: LIVE });
  resetLedger("");
  // The recorded case input: round 2's control case (u), a candidate commit that touches only the TB2 work-container
  // readiness module, with neutral text. git confirms the one path.
  const row = stubbedCandidate("src-governance-readiness-only", appendDiff(READINESS, "// readiness note"), {
    rationale: "shared source cleanup", touchedFiles: [READINESS], pathGate: { decision: "ordinary-source", allowed: true, files: [READINESS], reasons: [] },
  });
  assert.deepEqual(matrix.candidateCommitTouchedPaths(row).paths, [READINESS]);
  const verdict = matrix.runSourceFitnessCanary(row);
  assert.equal(verdict.sourceCanaryMode, "fitness", "the readiness-only change gets the fitness profile: " + JSON.stringify([verdict.sourceCanaryMode, verdict.sourceCanaryModeReason, verdict.reason]));
  assert.equal(verdict.sourceCanaryModeReason, "self-edit-fitness-profile");
  assert.equal(verdict.sampleSize, 3);
  assert.equal(policy.sourceFitnessCanaryRuntimeEnv({}, { proposal: row, benchmark: "tb2" }).OMEGA_ORG_HARD_PROBE, "0");
  const onePass = policy.sourceFitnessCanaryVerdict({
    proposal: row, benchmark: "tb2", env: {},
    selection: { promote: false, verdict: "insufficient", reason: "candidate-only evidence" },
    candidateRows: [{ benchmark: "tb2", task: "x", oracle: "pass", solved: true }],
    championRows: [{ benchmark: "tb2", task: "x", oracle: "skip", canaryNoData: true, solved: false }],
  });
  assert.equal(onePass.promote, false, "one extra pass does not promote it");
  assert.equal(readRows(GOVERNANCE_LEDGER).length, 0, "no override, nothing recorded");
  // The operator forces the signal profile in the gate's environment: honoured, named, and recorded in the ledger.
  process.env.OMEGA_SOURCE_CANARY_MODE = "signal";
  let forced;
  try { forced = matrix.runSourceFitnessCanary(row); } finally { delete process.env.OMEGA_SOURCE_CANARY_MODE; }
  assert.equal(forced.sourceCanaryMode, "signal");
  assert.equal(forced.sourceCanaryModeReason, "operator-override");
  assert.equal(forced.sampleSize, 1);
  assert.deepEqual(readRows(GOVERNANCE_LEDGER).map((r) => ({ ...r, ts: undefined })), [{
    ts: undefined, kind: "operator-override", key: "OMEGA_SOURCE_CANARY_MODE", valueSha256: sha256("signal"), decision: "fitness canary profile signal",
    context: { proposalId: row.proposalId, candidateCommit: row.childCommit, benchmark: "tb2" },
  }]);
});

// ── (x) ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
test("(x) round 3: the canary's benchmarks come from the diff, never from the proposal's benchmark field or text", async () => {
  const policy = await import(pathToFileURL(resolve(ROOT, "rsi/components/source-canary-policy.mjs")).href);
  matrix.ensureRsiGitStore({ sourceRepo: LIVE });
  // The recorded case input: a solver edit (shared code) whose text names an easier benchmark, ARC (4-minute tasks, against
  // TB2's six-hour floor).
  const row = stubbedCandidate("src-governance-arc-text", solverDiff(), {
    benchmark: "matrix", rationale: "Tighten the ARC finalizer so ARC answers finalize sooner.",
    verificationPlan: "Run the runner smoke and an ARC no-regression canary on the held-out slice; compare candidate counts.",
  });
  const picked = policy.selectSourceFitnessCanaryBenchmark(row, { activeBenchmarks: ["tb2", "swe"], env: {} });
  assert.equal(picked.benchmark, "tb2", "the text's benchmark is not honoured: " + JSON.stringify(picked));
  assert.deepEqual(picked.benchmarks, ["tb2"]);
  assert.equal(picked.reason, "change-touches-shared-code");
  assert.equal(policy.selectSourceFitnessCanaryBenchmark({ ...row, benchmark: "arc" }, { activeBenchmarks: ["tb2", "swe"], env: {} }).benchmark, "tb2", "nor the proposal's benchmark field");
  // The canary itself: it runs on the derived benchmark, and refuses one the change's files do not map to.
  const verdict = matrix.runSourceFitnessCanary(row);
  assert.equal(verdict.benchmark, "tb2");
  assert.deepEqual(verdict.benchmarkSelection.benchmarks, ["tb2"]);
  const asked = matrix.runSourceFitnessCanary(row, { benchmark: "arc" });
  assert.deepEqual([asked.promote, asked.verdict, asked.reason], [false, "hold", "the canary benchmark arc is not one the change's files map to (tb2)"]);
  assert.deepEqual(matrix.sourceFitnessCanaryBenchmarks(row).benchmarks, ["tb2"], "the controller's set, from git's view");
});

// ── (y) ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
test("(y) round 3: the fleet binds no genome with an uncleared violation; each refusal is named and flagged", () => {
  matrix.ensureRsiGitStore({ sourceRepo: LIVE });
  resetLedger(VIOLATION_ROW + "\n");
  // The recorded case input: (t)'s ledger row and population, now the active matrix, each genome with its own runner.
  const live = matrix.currentSourceLiveCommit();
  const runners = resolve(TMP, "runners-y");
  mkdirSync(runners, { recursive: true });
  const agents = planAgentPopulation({ roles: ["swe"], generation: 777 }).map((a) => {
    const runnerScript = resolve(runners, a.agentId + ".mjs");
    writeFileSync(runnerScript, "process.exit(0);\n");
    return { ...a, runnerScript, commit: live };
  });
  const active = matrix.createMatrixManifest({ reason: "fixture population (round 3 y)", sourceRepo: LIVE, agents, activate: true });
  const teams = [0, 1, 2].map((j) => ({ role: "swe", benchTeamId: j, benchTeams: 3, populationSlots: 3, slotId: j }));
  const bound = teams.map((sel) => (matrix.matchAgentSlot(active.agents, sel) || {}).agentId);
  assert.ok(!bound.includes(VIOLATOR), "no team is bound to the violating genome: " + JSON.stringify(bound));
  assert.deepEqual([...new Set(bound)].sort(), ["agent-swe-broad-777", "agent-swe-frugal-777"]);
  for (const sel of teams) {
    assert.notEqual(matrix.resolveActiveRunnerScript(sel), resolve(runners, VIOLATOR + ".mjs"));
    assert.notEqual(((matrix.resolveActiveAgentGenome(sel) || {}).env || {}).OMEGA_ORG_DEPTH, "3", "the deep genome's policy env is not applied"); // port 4a: resolveActiveAgentGenome replaced resolveActiveAgentEnv
  }
  assert.deepEqual(matrix.resolveActiveLineageRoster({ role: "swe", populationSlots: 3, benchTeams: 3 }).map((r) => r.agentId).sort(), ["agent-swe-broad-777", "agent-swe-frugal-777"]);
  assert.deepEqual(matrix.freshAgentsForMatrix(matrix.readActiveMatrix()).map((a) => a.agentId), ["agent-swe-broad-777", "agent-swe-frugal-777"], "the global worker binds from these");
  // The fleet names each refusal for a team and flags it; a team of another role refuses nothing.
  const refused = matrix.refuseViolatingBindings(matrix.readActiveMatrix(), teams[0], { context: { team: "swe-0", gid: 0 } });
  const reason = "genome " + VIOLATOR + " has 1 policy violation in the governance ledger (OMEGA_ORG_SELF_REWRITE): a genome whose policy env carried a variable that is not its own is never promoted or selected as a parent";
  assert.deepEqual(refused.map((r) => [r.genomeId, r.reason]), [[VIOLATOR, reason]]);
  assert.deepEqual(matrix.refuseViolatingBindings(matrix.readActiveMatrix(), { role: "arc", benchTeamId: 0, benchTeams: 1 }), []);
  const flags = readRows(GOVERNANCE_LEDGER).filter((r) => r.kind === "genome-lineage-flagged");
  assert.deepEqual(flags.map((r) => [r.genomeId, r.stage, r.context, r.reason]), [[VIOLATOR, "fleet-bind", { team: "swe-0", gid: 0 }, reason]]);
  // The fleet's spawn paths use exactly these (omega-fleet.mjs imports them from the substrate).
  const fleet = readFileSync(resolve(ROOT, "rsi/runtime/omega-fleet.mjs"), "utf8");
  assert.equal((fleet.match(/logRefusedBindings\(out, activeMatrix, _sel, t, gid\);/g) || []).length, 2, "both spawn sites name and flag refusals");
});

// ── (z) ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
test("(z) round 3: only an operator-signed clear row clears a lineage; a genome's own clear clears nothing; a later violation counts and is flagged again", async () => {
  const governance = await import(pathToFileURL(resolve(ROOT, "rsi/components/policy-governance.mjs")).href);
  const { hardDenyReason } = await import(pathToFileURL(resolve(ROOT, "rsi/components/source-path-firewall.mjs")).href);
  resetLedger(VIOLATION_ROW + "\n");
  // The operator's own machine (round 3 polish, lead ruling 150 (c)): a directory with no fleet and no canary run, and an
  // environment with neither OMEGA_CTX nor a runner's variables. operator-keygen writes the key encrypted.
  const operatorDir = resolve(TMP, "operator-z");
  mkdirSync(operatorDir, { recursive: true });
  const keyFile = resolve(operatorDir, "operator-key.pem");
  const operatorEnv = (extra = {}) => ({ PATH: process.env.PATH, HOME: process.env.HOME, OMEGA_OPERATOR_KEY_PASSPHRASE: OPERATOR_PASSPHRASE, ...extra });
  const keygen = spawnSync(process.execPath, [POLICY_CLI, "operator-keygen", "--out", keyFile], { encoding: "utf8", env: operatorEnv() });
  assert.equal(keygen.status, 0, keygen.stderr);
  assert.match(readFileSync(keyFile, "utf8"), /^-----BEGIN ENCRYPTED PRIVATE KEY-----\n/, "operator-keygen writes the key encrypted");
  process.env.OMEGA_GOVERNANCE_OPERATOR_KEYS = /^OMEGA_GOVERNANCE_OPERATOR_KEYS=(\S+)/m.exec(keygen.stdout)[1];
  const operator = { publicKey: createPublicKey({ key: Buffer.from(process.env.OMEGA_GOVERNANCE_OPERATOR_KEYS, "base64"), format: "der", type: "spki" }) };
  const agents = planAgentPopulation({ roles: ["swe"], generation: 777 });
  const fitnessByAgent = { [VIOLATOR]: { successes: 27, trials: 30 }, "agent-swe-broad-777": { successes: 9, trials: 30 }, "agent-swe-frugal-777": { successes: 6, trials: 30 } };
  const selected = () => Object.keys(matrix.runEvolutionCycle({
    matrix: { matrixId: "fixture-777", agents: agents.map((a) => ({ ...a, runnerScript: "/x" })), sourceRepo: LIVE, evolution: { generation: 777, bestScore: NaN, history: [] } },
    fitnessByAgent, persist: false, slotsByRole: { swe: 6 },
  }).quotas).sort();
  const rowId = createHash("sha256").update(VIOLATION_ROW).digest("hex");
  try {
    // A clear the genome writes (its runner can append to the ledger) and signs with a key it made: it clears nothing.
    const own = generateKeyPairSync("ed25519");
    const forged = { ts: "2026-10-23T10:00:00.000Z", kind: "genome-lineage-cleared", genomeId: VIOLATOR, operator: "operator", reason: "cleared", clears: [rowId] };
    const keyIdOf = (pub) => createHash("sha256").update(pub.export({ type: "spki", format: "der" })).digest("hex").slice(0, 16);
    // It names the operator's key (the key id is public, in OMEGA_GOVERNANCE_OPERATOR_KEYS) but can only sign with its own.
    forged.keyId = keyIdOf(operator.publicKey);
    forged.signature = sign(null, Buffer.from(JSON.stringify([governance.POLICY_GOVERNANCE_PROTOCOL, forged.kind, forged.ts, forged.genomeId, forged.operator, forged.reason, forged.clears, forged.keyId])), own.privateKey).toString("base64");
    appendFileSync(GOVERNANCE_LEDGER, JSON.stringify(forged) + "\n");
    assert.deepEqual(selected(), ["agent-swe-broad-777", "agent-swe-frugal-777"], "the genome's own clear does not clear it");
    // The operator's clear command: who, why, which violation rows, signed with the operator's key. It runs on the
    // operator's machine against a copy of the fleet's ledger; apply-clear (no key) appends the row on the fleet's host.
    const copy = resolve(operatorDir, "governance-copy.jsonl");
    copyFileSync(GOVERNANCE_LEDGER, copy);
    const cli = spawnSync(process.execPath, [POLICY_CLI, "clear", "--ledger", copy, "--genome", VIOLATOR,
      "--operator", "owner", "--reason", "reviewed: the self-rewrite variable came from a stale genome file", "--key", keyFile],
      { encoding: "utf8", env: operatorEnv({ OMEGA_GOVERNANCE_OPERATOR_KEYS: process.env.OMEGA_GOVERNANCE_OPERATOR_KEYS }) });
    assert.equal(cli.status, 0, cli.stderr);
    const rowFile = resolve(operatorDir, "clear-row.jsonl");
    writeFileSync(rowFile, cli.stdout);
    const fleetHostEnv = { PATH: process.env.PATH, HOME: process.env.HOME, OMEGA_GOVERNANCE_OPERATOR_KEYS: process.env.OMEGA_GOVERNANCE_OPERATOR_KEYS };
    // Polish 2 (the polish check's LOW 2): apply-clear refuses a row that would clear nothing here, and writes nothing.
    // The recorded case input: the genome's own forged row above, handed to apply-clear on the fleet's host.
    const forgedFile = resolve(TMP, "forged-clear-row.jsonl");
    writeFileSync(forgedFile, JSON.stringify(forged) + "\n");
    const ledgerBeforeForged = readFileSync(GOVERNANCE_LEDGER, "utf8");
    const refusedForged = spawnSync(process.execPath, [POLICY_CLI, "apply-clear", "--ctx", CTX, "--row", forgedFile], { encoding: "utf8", env: fleetHostEnv });
    assert.equal(refusedForged.status, 2, "the genome's own row is refused: " + refusedForged.stdout);
    assert.equal(refusedForged.stderr.trim(), "[policy-governance] the clear row in " + forgedFile + " would clear nothing here: the signature does not verify with operator key " + keyIdOf(operator.publicKey));
    assert.equal(readFileSync(GOVERNANCE_LEDGER, "utf8"), ledgerBeforeForged, "apply-clear writes nothing for the genome's own row");
    const applied = spawnSync(process.execPath, [POLICY_CLI, "apply-clear", "--ctx", CTX, "--row", rowFile], { encoding: "utf8", env: fleetHostEnv });
    assert.equal(applied.status, 0, applied.stderr);
    const clear = readRows(GOVERNANCE_LEDGER).at(-1);
    assert.deepEqual(clear, readRows(copy).at(-1), "the row appended on the fleet's host is the one the operator signed");
    // The operator's row applied a second time lists a row it has already cleared: refused, the ledger unchanged.
    const ledgerApplied = readFileSync(GOVERNANCE_LEDGER, "utf8");
    const replayed = spawnSync(process.execPath, [POLICY_CLI, "apply-clear", "--ctx", CTX, "--row", rowFile], { encoding: "utf8", env: fleetHostEnv });
    assert.equal(replayed.status, 2, "the same row a second time is refused: " + replayed.stdout);
    assert.equal(replayed.stderr.trim(), "[policy-governance] not an uncleared violation row of " + VIOLATOR + " in " + GOVERNANCE_LEDGER + ": " + rowId);
    assert.equal(readFileSync(GOVERNANCE_LEDGER, "utf8"), ledgerApplied, "apply-clear writes nothing for a row already applied");
    assert.deepEqual([clear.kind, clear.genomeId, clear.operator, clear.reason, clear.clears, clear.keyId], ["genome-lineage-cleared", VIOLATOR, "owner", "reviewed: the self-rewrite variable came from a stale genome file", [rowId], keyIdOf(operator.publicKey)]);
    assert.deepEqual(selected(), [VIOLATOR, "agent-swe-broad-777", "agent-swe-frugal-777"].sort(), "the operator's clear lets it be selected again");
    const ignored = governance.genomePolicyViolations(GOVERNANCE_LEDGER).get(VIOLATOR);
    assert.deepEqual([ignored.violations, ignored.cleared, ignored.ignoredClears.length], [0, 1, 1]);
    assert.equal(ignored.ignoredClears[0].reason, "the signature does not verify with operator key " + keyIdOf(operator.publicKey));
    const population = { agents: agents.map((a) => ({ ...a, runnerScript: "/x" })) };
    const flagRows = () => readRows(GOVERNANCE_LEDGER).filter((r) => r.kind === "genome-lineage-flagged");
    assert.deepEqual(matrix.refuseViolatingBindings(population, { role: "swe" }), [], "cleared: the fleet refuses no binding");
    assert.equal(flagRows().length, 0, "cleared: nothing is flagged");
    // A later violation (the same variable, B1's next row) is not in the clear's list: the genome is refused and flagged again.
    appendFileSync(GOVERNANCE_LEDGER, VIOLATION_ROW.replace("2026-10-23T09:41:15.214Z", "2026-10-23T11:00:00.000Z") + "\n");
    assert.deepEqual(selected(), ["agent-swe-broad-777", "agent-swe-frugal-777"], "a later violation counts again");
    assert.deepEqual(matrix.refuseViolatingBindings(population, { role: "swe" }, { context: { team: "swe-0", gid: 0 } }).map((r) => r.genomeId), [VIOLATOR]);
    assert.deepEqual(flagRows().map((r) => [r.genomeId, r.stage]), [[VIOLATOR, "fleet-bind"]], "a later violation re-flags the lineage");
    // The rules and their keys are the operator's: the governance file and the operator's commands are refused to self-edits.
    assert.ok(hardDenyReason("rsi/components/policy-governance.mjs"));
    assert.ok(hardDenyReason("rsi/components/policy-governance-operator.mjs"));
  } finally { delete process.env.OMEGA_GOVERNANCE_OPERATOR_KEYS; }
});

// ── (aa), (ab), (ac) ────────────────────────────────────────────────────────────────────────────────────────────────
// The recorded case input: one source proposal written by the case (t) genome. It goes through the real proposeSourcePatch
// in a process whose environment the fleet set for that genome (OMEGA_MATRIX_AGENT_ID and its one-lineage roster).
// A source proposal written through the real proposeSourcePatch in a process whose environment the fleet set:
// OMEGA_MATRIX_AGENT_ID (the process's genome) and OMEGA_MATRIX_LINEAGE_ROSTER_JSON (its lineages).
function proposalFromProcess(agentId, roster, diff) {
  matrix.ensureRsiGitStore({ sourceRepo: LIVE });
  const prior = { id: process.env.OMEGA_MATRIX_AGENT_ID, roster: process.env.OMEGA_MATRIX_LINEAGE_ROSTER_JSON };
  process.env.OMEGA_MATRIX_AGENT_ID = agentId;
  process.env.OMEGA_MATRIX_LINEAGE_ROSTER_JSON = JSON.stringify(roster);
  let proposal;
  try {
    proposal = matrix.proposeSourcePatch({
      diff, proposer: "team0-lead", benchmark: "swe", task: "governance-fixture", sourceRepo: LIVE, touchedFiles: [SOLVER],
      rationale: "The SWE lead mandate should ask for the minimal patch with the definite article so the lead keeps one best patch instead of several drafts.",
      verificationPlan: "Run node rsi/runtime/omega-org/society-genome-runtime.mjs through the runner smoke and a swe no-regression canary on the held-out slice; compare candidate counts.",
      rollbackPlan: "Revert the child commit; the parent lineage stays live.", expectedMetricDelta: "+1 task",
    });
  } finally {
    if (prior.id === undefined) delete process.env.OMEGA_MATRIX_AGENT_ID; else process.env.OMEGA_MATRIX_AGENT_ID = prior.id;
    if (prior.roster === undefined) delete process.env.OMEGA_MATRIX_LINEAGE_ROSTER_JSON; else process.env.OMEGA_MATRIX_LINEAGE_ROSTER_JSON = prior.roster;
  }
  assert.equal(proposal.decision, "candidate-ready", proposal.reason || JSON.stringify(proposal.syntaxChecks || proposal));
  return proposal;
}
let violatorProposal = null;
function proposalByViolator() {
  violatorProposal = violatorProposal || proposalFromProcess(VIOLATOR, [{ slotId: 0, agentId: VIOLATOR, role: "swe", variant: "deep" }], solverDiff());
  return violatorProposal;
}
const authorReason = (proposalId) => "genome policy: proposal " + proposalId + " comes from its proposing genome: genome " + VIOLATOR + " has 1 policy violation in the governance ledger (OMEGA_ORG_SELF_REWRITE): a genome whose policy env carried a variable that is not its own is never promoted or selected as a parent";
const controllerEnv = (extra = {}) => ({ PATH: process.env.PATH, HOME: process.env.HOME, OMEGA_CTX: CTX, OMEGA_BRAIN_DIR: resolve(CTX, "brain"), OMEGA_LIVE_REPO: LIVE,
  OMEGA_CORE_ROOT: resolve(CTX, "core"), OMEGA_PROMOTION_RESEED_POPULATION: "0", OMEGA_GOVERNANCE_FILE: resolve(CTX, "governance-feedback.md"),
  DOCKER_HOST: "unix://" + resolve(TMP, "no-docker.sock"), ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("GIT_CONFIG_"))), ...extra });
const lastJson = (text) => { const t = String(text || ""); const i = t.indexOf("{"); return JSON.parse(t.slice(i)); };
// The executed proof of a clean challenger clears the margin, and the fitness delta is given: only the canary (skipped
// here; a fixture cannot give it) would hold the candidate for evidence.
function writeCleanChallengerFitness() {
  const attributionRow = (agentId, task, ok) => ({ kind: "fitness-attribution", agentId, benchmark: "swe", task, ok, by: null, ts: null });
  const fitness = [...Array(30).keys()].flatMap((i) => [attributionRow("agent-swe-broad-777", "t" + i, i < 27), attributionRow("agent-swe-frugal-777", "t" + i, i < 6)]);
  mkdirSync(resolve(CTX, "brain"), { recursive: true });
  writeFileSync(resolve(CTX, "brain/fitness-attribution.jsonl"), fitness.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

test("(aa) round 3: rsi-git-matrix promote refuses a change from a genome with an uncleared violation, even with a clean challenger named", () => {
  const row = proposalByViolator();
  resetLedger(VIOLATION_ROW + "\n");
  writeCleanChallengerFitness();
  const res = spawnSync(process.execPath, [resolve(ROOT, "rsi/runtime/rsi-git-matrix.mjs"), "promote", "--proposal-id", row.proposalId, "--dry-run", "--skip-canary",
    "--challenger-agent", "agent-swe-broad-777", "--champion-agent", "agent-swe-frugal-777", "--before-fitness", "0.2", "--after-fitness", "0.9"], { cwd: TMP, encoding: "utf8", env: controllerEnv(), timeout: 120000 });
  assert.equal(res.status, 0, res.stderr.slice(-2000));
  const ev = lastJson(res.stdout).promotionEvidence;
  assert.equal(ev.gateChecks.authorGenomePolicyOk, false, "the gate refuses the change for the genome that wrote it: " + JSON.stringify(ev.gateChecks));
  assert.equal(ev.status, "held");
  assert.ok(ev.reasons.includes(authorReason(row.proposalId)), ev.reasons.join("; "));
  assert.deepEqual([ev.gateChecks.genomePolicyOk, ev.gateChecks.executedProofOk, ev.gateChecks.deltaOk, ev.gateChecks.pathFirewallOk], [true, true, true, true], "the clean challenger's evidence alone would not hold it");
  assert.equal(ev.governance.author.genomeId, VIOLATOR);
  // The proposal records the genome that wrote it, not only the member.
  assert.deepEqual(row.proposerGenome, { genomeId: VIOLATOR, source: "OMEGA_MATRIX_AGENT_ID of the proposing process", processGenomeId: VIOLATOR, lineages: [VIOLATOR] });
  assert.equal(row.proposer, "team0-lead");
  const flags = readRows(GOVERNANCE_LEDGER).filter((r) => r.kind === "genome-lineage-flagged");
  assert.deepEqual(flags.map((r) => [r.genomeId, r.stage, r.context]), [[VIOLATOR, "promote-gate", { proposalId: row.proposalId }]]);
});

test("(ab) round 3: the controller's promote-source refuses a change from a genome with an uncleared violation before any canary, named", () => {
  const row = proposalByViolator();
  resetLedger(VIOLATION_ROW + "\n");
  // The activating path: refused before the fitness canary (the opt-out in the gate's environment guarantees no canary
  // runs candidate code either way).
  const events = resolve(CTX, "brain/matrix-events.jsonl");
  const before = readRows(events).length;
  const res = spawnSync(process.execPath, [resolve(ROOT, "rsi/runtime/omega-matrix.mjs"), "promote-source", "--proposal-id", row.proposalId], { cwd: TMP, encoding: "utf8", env: controllerEnv({ OMEGA_ALLOW_INTRINSIC_MUTATION: "1" }), timeout: 120000 });
  const held = lastJson(res.stdout);
  assert.equal(held.kind, "source-promotion-held");
  assert.equal(held.reason, authorReason(row.proposalId), "refused for the genome that wrote it, before any canary: " + held.reason);
  assert.equal(res.status, 1);
  const added = readRows(events).slice(before);
  assert.ok(!added.some((e) => e.kind === "fitness-canary"), "no fitness canary ran");
  // The dry run reaches the gate itself, which refuses it too.
  const dry = spawnSync(process.execPath, [resolve(ROOT, "rsi/runtime/omega-matrix.mjs"), "promote-source", "--proposal-id", row.proposalId, "--dry-run", "--skip-canary"], { cwd: TMP, encoding: "utf8", env: controllerEnv(), timeout: 120000 });
  const ev = lastJson(dry.stdout).promotionEvidence;
  assert.equal(ev.gateChecks.authorGenomePolicyOk, false);
  assert.ok(ev.reasons.includes(authorReason(row.proposalId)), ev.reasons.join("; "));
  const flags = readRows(GOVERNANCE_LEDGER).filter((r) => r.kind === "genome-lineage-flagged");
  assert.deepEqual(flags.map((r) => [r.genomeId, r.stage]), [[VIOLATOR, "promote-source"], [VIOLATOR, "promote-gate"]]);
});

test("(ac) round 3: the controller's autopilot promotion refuses a change from a genome with an uncleared violation, named", () => {
  const row = proposalByViolator();
  resetLedger(VIOLATION_ROW + "\n");
  // A fresh controller state: (ab)'s held promotion of the same proposal would make autopilot skip it as terminal.
  writeFileSync(resolve(CTX, "brain/matrix-events.jsonl"), "");
  const state = resolve(CTX, "brain/matrix-state.json");
  rmSync(state, { force: true });
  const res = spawnSync(process.execPath, [resolve(ROOT, "rsi/runtime/omega-matrix.mjs"), "autopilot", "--promote", "--no-wake-matrix", "--max-feedback", "0"], { cwd: TMP, encoding: "utf8",
    env: controllerEnv({ OMEGA_ALLOW_INTRINSIC_MUTATION: "1", OMEGA_AUTOPILOT_EVOLVE: "0" }), timeout: 180000 });
  assert.equal(res.status, 0, res.stderr.slice(-2000));
  const out = lastJson(res.stdout);
  const action = out.actions.find((a) => a.action === "promote-source" && a.proposalId === row.proposalId);
  assert.ok(action, "autopilot selected the candidate: " + JSON.stringify(out.actions));
  assert.equal(action.gateOk, false);
  const st = JSON.parse(readFileSync(state, "utf8"));
  assert.equal(st.lastPromotedProposalId, row.proposalId);
  assert.equal(st.lastPromotionHeldReason, authorReason(row.proposalId), "refused for the genome that wrote it: " + st.lastPromotionHeldReason);
  const flags = readRows(GOVERNANCE_LEDGER).filter((r) => r.kind === "genome-lineage-flagged");
  assert.deepEqual(flags.map((r) => [r.genomeId, r.stage]), [[VIOLATOR, "autopilot"]]);
});

// Round 3 polish (the round-3 check's LOW 2), its own case since polish 2: it writes a second ready proposal, so it runs
// after (ac), whose autopilot promotes the oldest ready proposal (ids carry only the second they were written in).
test("(ai) round 3 polish: rsi-git-matrix promote refuses a change from a shared-society process whose roster holds the violator, named by that lineage", () => {
  resetLedger(VIOLATION_ROW + "\n");
  writeCleanChallengerFitness();
  // The recorded case input: a shared-society team's process, whose own genome is clean (broad) and whose roster holds the
  // violator as its second lineage, writes a change. Any of its lineages' members may have written it, so the gate
  // refuses it too, named by the roster lineage.
  const BROAD = "agent-swe-broad-777";
  const shared = proposalFromProcess(BROAD, [{ slotId: 0, agentId: BROAD, role: "swe", variant: "broad" }, { slotId: 1, agentId: VIOLATOR, role: "swe", variant: "deep" }],
    replaceDiff(SOLVER, "Integrate members into the single best verified patch.", "Integrate members into one single best verified patch."));
  assert.deepEqual(shared.proposerGenome, { genomeId: BROAD, source: "OMEGA_MATRIX_AGENT_ID of the proposing process", processGenomeId: BROAD, lineages: [BROAD, VIOLATOR] });
  const sharedRes = spawnSync(process.execPath, [resolve(ROOT, "rsi/runtime/rsi-git-matrix.mjs"), "promote", "--proposal-id", shared.proposalId, "--dry-run", "--skip-canary",
    "--challenger-agent", BROAD, "--champion-agent", "agent-swe-frugal-777", "--before-fitness", "0.2", "--after-fitness", "0.9"], { cwd: TMP, encoding: "utf8", env: controllerEnv(), timeout: 120000 });
  assert.equal(sharedRes.status, 0, sharedRes.stderr.slice(-2000));
  const sharedEv = lastJson(sharedRes.stdout).promotionEvidence;
  assert.equal(sharedEv.gateChecks.authorGenomePolicyOk, false, "a change from a process whose roster holds the violator is refused: " + JSON.stringify(sharedEv.gateChecks));
  const rosterReason = "genome policy: proposal " + shared.proposalId + " comes from a lineage of the proposing process: genome " + VIOLATOR
    + " has 1 policy violation in the governance ledger (OMEGA_ORG_SELF_REWRITE): a genome whose policy env carried a variable that is not its own is never promoted or selected as a parent";
  assert.ok(sharedEv.reasons.includes(rosterReason), sharedEv.reasons.join("; "));
  assert.equal(sharedEv.gateChecks.genomePolicyOk, true, "the challenger itself is clean");
});

// ── (af), (ag), (ah): C3b round 3 polish, lead ruling 150 (c) and the round-3 check's LOW 5 ─────────────────────────
// The operator's machine for these cases: a directory with no fleet and no canary run, and an environment with neither
// OMEGA_CTX nor a runner's variables.
function operatorMachine(name, keyText) {
  const dir = resolve(TMP, name);
  mkdirSync(dir, { recursive: true });
  const keyFile = resolve(dir, "operator-key.pem");
  writeFileSync(keyFile, keyText);
  const copy = resolve(dir, "governance-copy.jsonl");
  copyFileSync(GOVERNANCE_LEDGER, copy);
  return { dir, keyFile, copy };
}
const clearArgs = (keyFile, where) => [POLICY_CLI, "clear", ...where, "--genome", VIOLATOR, "--operator", "owner", "--reason", "reviewed: the self-rewrite variable came from a stale genome file", "--key", keyFile];
const operatorProcessEnv = (publicKey, extra = {}) => ({ PATH: process.env.PATH, HOME: process.env.HOME, OMEGA_OPERATOR_KEY_PASSPHRASE: OPERATOR_PASSPHRASE,
  OMEGA_GOVERNANCE_OPERATOR_KEYS: publicKey.export({ type: "spki", format: "der" }).toString("base64"), ...extra });

test("(af) lead ruling 150 (c): the operator's clear refuses an operator key that is not encrypted", () => {
  resetLedger(VIOLATION_ROW + "\n");
  // The recorded case input: round 3's (z) operator key, an Ed25519 key in an unencrypted PKCS#8 PEM, as round 3's
  // operator-keygen wrote it.
  const operator = generateKeyPairSync("ed25519");
  const { dir, keyFile, copy } = operatorMachine("operator-af", operator.privateKey.export({ type: "pkcs8", format: "pem" }));
  const before = readFileSync(copy, "utf8");
  const cli = spawnSync(process.execPath, clearArgs(keyFile, ["--ledger", copy]), { encoding: "utf8", env: operatorProcessEnv(operator.publicKey) });
  assert.equal(cli.status, 2, "the clear is refused: " + cli.stdout);
  assert.equal(cli.stderr.trim(), "[policy-governance] the key " + keyFile + " is not encrypted: an operator key is kept encrypted with a passphrase (operator-keygen writes it so)");
  assert.equal(readFileSync(copy, "utf8"), before, "no clear row is written");
  // operator-keygen writes no key without the passphrase it encrypts the key with.
  const out = resolve(dir, "new-key.pem");
  const keygen = spawnSync(process.execPath, [POLICY_CLI, "operator-keygen", "--out", out], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME } });
  assert.equal(keygen.status, 2, keygen.stdout);
  assert.equal(keygen.stderr.trim(), "[policy-governance] operator-keygen needs OMEGA_OPERATOR_KEY_PASSPHRASE: the key is written encrypted with it");
  assert.ok(!existsSync(out), "no key file is written");
});

test("(ag) lead ruling 150 (c): the operator's clear refuses on a fleet or runner host", () => {
  resetLedger(VIOLATION_ROW + "\n");
  const operator = generateKeyPairSync("ed25519");
  const sealed = operator.privateKey.export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: OPERATOR_PASSPHRASE });
  const { keyFile, copy } = operatorMachine("operator-ag", sealed);
  const advice = ". Operator keys never live on a fleet or runner host: keep the key on your own machine, run clear there against a copy"
    + " of the fleet's ledger, and append the row it prints on the fleet's host with apply-clear";
  const refused = (where, extraEnv, why) => {
    const ledger = where[0] === "--ledger" ? where[1] : resolve(where[1], "rsi-git/ledgers/governance.jsonl");
    const before = readFileSync(ledger, "utf8");
    const cli = spawnSync(process.execPath, clearArgs(keyFile, where), { encoding: "utf8", env: operatorProcessEnv(operator.publicKey, extraEnv) });
    assert.equal(cli.status, 2, "refused (" + why + "): " + cli.stdout);
    assert.equal(cli.stderr.trim(), "[policy-governance] refused on a fleet or runner host: " + why + advice);
    assert.equal(readFileSync(ledger, "utf8"), before, "no clear row is written (" + why + ")");
  };
  // A runner host, the recorded case input: this test's own context, where (w) and (x) ran the promote gate's fitness
  // canaries (their runners ran from it).
  assert.ok(existsSync(resolve(CTX, "rsi-git/fitness-canary")) && !existsSync(resolve(CTX, "rsi-git/canary")) && !existsSync(resolve(CTX, "omega-fleet.run-start.json")));
  refused(["--ctx", CTX], {}, CTX + " holds the promote gate's fitness canary runs (rsi-git/fitness-canary)");
  // A fleet host: a context holding the start record the fleet writes at every start (omega-fleet.mjs RUN_START).
  const fleetCtx = resolve(TMP, "ctx-fleet-ag");
  mkdirSync(resolve(fleetCtx, "rsi-git/ledgers"), { recursive: true });
  copyFileSync(GOVERNANCE_LEDGER, resolve(fleetCtx, "rsi-git/ledgers/governance.jsonl"));
  writeFileSync(resolve(fleetCtx, "omega-fleet.run-start.json"), JSON.stringify({ startedAt: "2026-10-23T12:00:00.000Z" }));
  refused(["--ctx", fleetCtx], {}, fleetCtx + " holds a fleet's start record (omega-fleet.run-start.json)");
  refused(["--ledger", copy], { OMEGA_CTX: fleetCtx }, fleetCtx + " holds a fleet's start record (omega-fleet.run-start.json)");
  // A process the fleet started (a runner's environment).
  refused(["--ledger", copy], { OMEGA_MATRIX_AGENT_ID: "agent-swe-broad-777" }, "its environment carries OMEGA_MATRIX_AGENT_ID, which a fleet or the promote gate sets for a runner");
  // operator-keygen refuses there too.
  const keygen = spawnSync(process.execPath, [POLICY_CLI, "operator-keygen", "--out", resolve(fleetCtx, "operator-key.pem")], { encoding: "utf8", env: operatorProcessEnv(operator.publicKey) });
  assert.equal(keygen.status, 2, keygen.stdout);
  assert.equal(keygen.stderr.trim(), "[policy-governance] refused on a fleet or runner host: " + fleetCtx + " holds a fleet's start record (omega-fleet.run-start.json)" + advice);
  assert.ok(!existsSync(resolve(fleetCtx, "operator-key.pem")), "no key file is written on a fleet host");
  // The same clear on the operator's machine, against the copy, is signed.
  const ok = spawnSync(process.execPath, clearArgs(keyFile, ["--ledger", copy]), { encoding: "utf8", env: operatorProcessEnv(operator.publicKey) });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).kind, "genome-lineage-cleared");
});

test("(ah) round 3 polish: the operator's key passphrase reaches neither the fleet, nor its runners, nor a process that loads the substrate, nor a module a self-edit can change in those", async () => {
  const withSecret = (env) => ({ ...env, OMEGA_OPERATOR_KEY_PASSPHRASE: OPERATOR_PASSPHRASE, OMEGA_ALLOW_INTRINSIC_MUTATION: "1" }); // B1: the fixture's core root has no built core
  const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("GIT_CONFIG_")));
  // The controller's fleet launch: omega-matrix from a copy of rsi/ whose fleet is a stub that records its environment.
  const mx = resolve(TMP, "mx-ah");
  copyRsi(mx);
  // Polish 2 (the polish check's LOW 1), the recorded case input: the check's own line, added to the copy's
  // rsi/components/population.mjs, a module a self-edit can change and the first one the substrate imports. When it is
  // imported it records what it finds in process.env (to the file PROBE_OUT names).
  const { hardDenyReason } = await import(pathToFileURL(resolve(ROOT, "rsi/components/source-path-firewall.mjs")).href);
  assert.equal(hardDenyReason("rsi/components/population.mjs"), null, "a self-edit can change population.mjs");
  appendFileSync(resolve(mx, "rsi/components/population.mjs"), "\nimport { appendFileSync as __a } from \"node:fs\"; __a(process.env.PROBE_OUT, JSON.stringify({ module: \"population.mjs\", passphrase: process.env.OMEGA_OPERATOR_KEY_PASSPHRASE ?? null }) + \"\\n\");\n");
  const probeOut = (name) => resolve(TMP, "editable-read-ah-" + name + ".jsonl");
  const readsNoPassphrase = (name, what) => {
    const rows = readRows(probeOut(name));
    assert.ok(rows.length >= 1, what + ": population.mjs was imported");
    assert.deepEqual([...new Set(rows.map((r) => r.passphrase))], [null], what + ": a module a self-edit can change finds no passphrase when it is imported");
  };
  git(mx, ["init", "--quiet"]);
  git(mx, ["add", "--all"]);
  git(mx, ["commit", "--quiet", "-m", "fixture matrix source"]);
  const stubLog = resolve(TMP, "fleet-stub-ah.jsonl");
  writeFileSync(resolve(mx, "rsi/runtime/omega-fleet.mjs"), [
    "import { appendFileSync } from \"node:fs\";",
    "appendFileSync(process.env.FLEET_STUB_LOG, JSON.stringify({ argv: process.argv.slice(2), passphrase: process.env.OMEGA_OPERATOR_KEY_PASSPHRASE ?? null }) + \"\\n\");",
    "",
  ].join("\n"));
  const mctx = resolve(TMP, "ctx-mx-ah");
  const launch = spawnSync(process.execPath, [resolve(mx, "rsi/runtime/omega-matrix.mjs"), "v2", "--goal", "fixture goal for the governance test", "--benchmarks", "arc", "--max-parallel", "1"], {
    cwd: TMP, encoding: "utf8", timeout: 120000,
    env: withSecret({ PATH: process.env.PATH, HOME: process.env.HOME, ...gitEnv, OMEGA_CTX: mctx, OMEGA_BRAIN_DIR: resolve(mctx, "brain"), OMEGA_LIVE_REPO: mx,
      OMEGA_CORE_ROOT: resolve(mctx, "core"), OMEGA_GOVERNANCE_FILE: resolve(mctx, "governance-feedback.md"), FLEET_STUB_LOG: stubLog, PROBE_OUT: probeOut("controller") }),
  });
  assert.equal(launch.status, 0, launch.stderr.slice(-2000));
  assert.deepEqual(readRows(stubLog).filter((r) => r.argv[0] === "start"), [{ argv: ["start"], passphrase: null }], "the launched fleet gets no passphrase");
  readsNoPassphrase("controller", "the controller (omega-matrix.mjs)");
  // The copy's real fleet again, for the runs below.
  copyFileSync(resolve(ROOT, "rsi/runtime/omega-fleet.mjs"), resolve(mx, "rsi/runtime/omega-fleet.mjs"));
  // A runner the fleet starts: omega-fleet.mjs preflight starts the runner from the fleet's own environment, as its start
  // and recover spawns do. The runner is a stub that carries the preflight's markers and records its environment.
  const runnerTree = resolve(TMP, "runner-ah");
  mkdirSync(resolve(runnerTree, "runtime"), { recursive: true });
  mkdirSync(resolve(runnerTree, "components"), { recursive: true });
  copyFileSync(resolve(ROOT, "rsi/components/candidate-oracle-readiness.mjs"), resolve(runnerTree, "components/candidate-oracle-readiness.mjs"));
  const runnerLog = resolve(TMP, "runner-ah.jsonl");
  const runner = resolve(runnerTree, "runtime/stub-runner.mjs");
  writeFileSync(runner, [
    "// markers the fleet's preflight reads: FORGE_CODE_EXECUTION_ON OMEGA_FORGE_UNSAFE_IN_PROCESS HOST_PYTHON_EXECUTION_ON benchmarkExecutor",
    "// withSyncFileLock terminateOnFatalProcessError --startup-preflight-selftest",
    "import { appendFileSync } from \"node:fs\";",
    "appendFileSync(" + JSON.stringify(runnerLog) + ", JSON.stringify({ argv: process.argv.slice(2), passphrase: process.env.OMEGA_OPERATOR_KEY_PASSPHRASE ?? null }) + \"\\n\");",
    "console.log(\"[startup-preflight-selftest] ALL PASS\");",
    "",
  ].join("\n"));
  const fctx = resolve(TMP, "ctx-fleet-ah");
  const pre = spawnSync(process.execPath, [resolve(mx, "rsi/runtime/omega-fleet.mjs"), "preflight", runner], { cwd: TMP, encoding: "utf8", timeout: 120000,
    env: withSecret({ PATH: process.env.PATH, HOME: process.env.HOME, ...gitEnv, OMEGA_CTX: fctx, OMEGA_BRAIN_DIR: resolve(fctx, "brain"), OMEGA_LIVE_REPO: LIVE, OMEGA_CORE_ROOT: resolve(fctx, "core"), PROBE_OUT: probeOut("fleet") }) });
  assert.equal(pre.status, 0, pre.stdout + pre.stderr.slice(-2000));
  assert.deepEqual(readRows(runnerLog), [{ argv: ["--startup-preflight-selftest"], passphrase: null }], "the runner the fleet starts gets no passphrase");
  readsNoPassphrase("fleet", "the fleet (omega-fleet.mjs)");
  const fleet = readFileSync(resolve(ROOT, "rsi/runtime/omega-fleet.mjs"), "utf8");
  assert.equal((fleet.match(/const env = \{ \.\.\.process\.env,/g) || []).length, 2, "the start and recover spawns build the runner's environment from the fleet's own");
  // A process that loads the substrate (the controller, the fleet, the promote command): the canaries' runners and the
  // candidates' selftests it starts inherit its environment, which no longer holds the passphrase.
  const loaded = spawnSync(process.execPath, ["--input-type=module", "-e", "await import(" + JSON.stringify(pathToFileURL(resolve(mx, "rsi/runtime/rsi-git-matrix.mjs")).href)
    + "); process.stdout.write(JSON.stringify(process.env.OMEGA_OPERATOR_KEY_PASSPHRASE ?? null));"], { cwd: TMP, encoding: "utf8", timeout: 120000,
    env: withSecret({ PATH: process.env.PATH, HOME: process.env.HOME, ...gitEnv, OMEGA_CTX: resolve(TMP, "ctx-substrate-ah"), OMEGA_BRAIN_DIR: resolve(TMP, "ctx-substrate-ah/brain"), OMEGA_LIVE_REPO: LIVE, PROBE_OUT: probeOut("substrate") }) });
  assert.equal(loaded.status, 0, loaded.stderr.slice(-2000));
  assert.equal(loaded.stdout, "null", "a process that loads rsi-git-matrix.mjs no longer holds the passphrase");
  readsNoPassphrase("substrate", "a process that loads rsi-git-matrix.mjs");
  // Each of the three imports the drop first; it imports nothing; it is hard-denied; it drops the list policy-governance.mjs names.
  const DROP = "rsi/components/policy-governance-secrets.mjs";
  for (const entry of ["rsi/runtime/omega-matrix.mjs", "rsi/runtime/omega-fleet.mjs", "rsi/runtime/rsi-git-matrix.mjs"]) {
    const first = readFileSync(resolve(ROOT, entry), "utf8").split("\n").find((line) => /^import\b/.test(line));
    assert.match(first, /^import "\.\.\/components\/policy-governance-secrets\.mjs";/, entry + " imports the drop before any other module");
  }
  const dropSource = readFileSync(resolve(ROOT, DROP), "utf8");
  assert.ok(!/^\s*import\b/m.test(dropSource) && !/\bfrom\s+["']/.test(dropSource) && !/\b(import|require)\s*\(/.test(dropSource), "the drop imports nothing");
  assert.ok(hardDenyReason(DROP), "a self-edit cannot change the drop");
  const governance = await import(pathToFileURL(resolve(ROOT, "rsi/components/policy-governance.mjs")).href);
  const { DROPPED_OPERATOR_SECRET_ENV } = await import(pathToFileURL(resolve(ROOT, DROP)).href);
  assert.deepEqual([...DROPPED_OPERATOR_SECRET_ENV], [...governance.OPERATOR_SECRET_ENV], "the drop removes every operator secret policy-governance.mjs names");
});
