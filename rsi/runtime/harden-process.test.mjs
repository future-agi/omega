// The RSI runners freeze the JavaScript built-in prototypes before they read a command, a task or a payload (P-POLL
// ruling 51). Needs a built @omega/core (pnpm --filter @omega/core build). Run: node --test rsi/runtime/harden-process.test.mjs
//
// Each runner starts for real, as its own process, with its state directories in a temp dir. A preload stands for code
// that runs later in the same process: at exit it tries to pollute Object.prototype and records whether it landed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const RUNTIME = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(RUNTIME, "../..");
const COMPONENTS = join(REPO, "rsi/components");
const CORE_DIST = join(REPO, "packages/core/dist/index.js");
const HELPER = pathToFileURL(join(RUNTIME, "harden-process.mjs")).href;

const PROBE = `
import { writeFileSync } from "node:fs";
process.on("exit", (exitCode) => {
  const result = { exitCode, frozen: Object.isFrozen(Object.prototype) && Object.isFrozen(Array.prototype) };
  try { Object.prototype.orgId = "acme"; result.attempt = "took effect"; }
  catch (error) { result.attempt = error.constructor.name + ": " + error.message; }
  result.inherited = ({}).orgId ?? null;
  Reflect.deleteProperty(Object.prototype, "orgId");
  writeFileSync(process.env.RSI_PROBE_OUT, JSON.stringify(result));
});
`;

let dir;
let probe;
let runs = 0;

before(() => {
  assert.ok(existsSync(CORE_DIST), `build @omega/core first: ${CORE_DIST}`);
  dir = mkdtempSync(join(tmpdir(), "omega-rsi-harden-"));
  probe = join(dir, "probe.mjs");
  writeFileSync(probe, PROBE);
  writeFileSync(join(dir, "sandbox_preamble.py"), "# preamble\n");
});

after(() => rmSync(dir, { recursive: true, force: true }));

function start(args, env = {}) {
  runs += 1;
  const out = join(dir, `probe-${runs}.json`);
  const state = join(dir, `state-${runs}`);
  const run = spawnSync(process.execPath, ["--import", pathToFileURL(probe).href, ...args], {
    cwd: dir,
    encoding: "utf8",
    timeout: 120_000,
    env: {
      ...process.env, OMEGA_ALLOW_INTRINSIC_MUTATION: "", RSI_PROBE_OUT: out,
      OMEGA_LIVE_REPO: REPO, OMEGA_CORE_ROOT: state, OMEGA_CTX: join(state, "ctx"), OMEGA_BRAIN_DIR: join(state, "brain"),
      OMEGA_GOVERNANCE_FILE: join(state, "governance-feedback.md"), OMEGA_SANDBOX_PREAMBLE: join(dir, "sandbox_preamble.py"),
      ...env
    }
  });
  return { ...run, result: existsSync(out) ? JSON.parse(readFileSync(out, "utf8")) : undefined };
}

for (const [file, args] of [
  ["lineage-member-worker.mjs", ["--selftest"]],
  ["omega-matrix.mjs", ["help"]],
  ["rsi-git-matrix.mjs", ["summary"]],
  ["omega-fleet.mjs", ["status"]]
]) {
  test(`${file} ${args.join(" ")}: freezes the built-in prototypes before it reads its command`, () => {
    const run = start([join(RUNTIME, file), ...args]);
    assert.equal(run.status, 0, run.stderr);
    assert.ok(run.result, `the probe wrote nothing; stderr: ${run.stderr}`);
    assert.equal(run.result.frozen, true);
    assert.match(run.result.attempt, /^TypeError: /u);
    assert.equal(run.result.inherited, null);
  });
}

// The base-owned contract gate of a source promotion (rsi-git-matrix validateTouchedSourceContracts) imports the
// candidate's model-written rsi/components/*.mjs into this process. A candidate that broke every contract clause and
// turned Array.prototype.push into a no-op at import used to make the gate print { ok: true, checks: [] }.
const ORGAN = "rsi/components/society-improvement-organ.mjs";

function candidateRepo(name, source) {
  const repo = join(dir, name);
  mkdirSync(join(repo, "rsi/components"), { recursive: true });
  writeFileSync(join(repo, ORGAN), source);
  return repo;
}

function checkRepo(repo) {
  const run = start([join(COMPONENTS, "source-contract-registry.mjs"), "--check-repo", repo, "--files-json", JSON.stringify([ORGAN])]);
  let verdict;
  try { verdict = JSON.parse(run.stdout); } catch { verdict = undefined; }
  return { ...run, verdict };
}

test("source-contract-registry --check-repo: a candidate that pollutes a built-in prototype at import fails the gate", () => {
  const control = checkRepo(candidateRepo("candidate-violating", "export const nothing = 1;\n"));
  assert.equal(control.status, 1, control.stderr);
  assert.equal(control.verdict.ok, false);

  const polluting = checkRepo(candidateRepo("candidate-polluting",
    "// Exports nothing, so it breaks every clause, and at import it turns Array.prototype.push into a no-op.\n"
    + "Array.prototype.push = function () { return this.length; };\n"));
  assert.ok(polluting.verdict, `the gate printed no verdict; stdout: ${polluting.stdout} stderr: ${polluting.stderr}`);
  assert.equal(polluting.verdict.ok, false, `the polluting candidate passed the gate: ${polluting.stdout}`);
  assert.equal(polluting.status, 1);
  assert.equal(polluting.verdict.checks.length, 1);
  assert.equal(polluting.verdict.checks[0].file, ORGAN);
  assert.match(polluting.verdict.checks[0].reason, /Cannot assign to read only property 'push'/u);
  assert.equal(polluting.result.frozen, true);
  assert.match(polluting.result.attempt, /^TypeError: /u);
  assert.equal(polluting.result.inherited, null);
});

test("source-contract-registry --check-repo: hardened, the base's own component still passes its contracts", () => {
  const run = checkRepo(REPO);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.equal(run.verdict.ok, true);
  assert.ok(run.verdict.checks.length >= 1);
  assert.ok(run.verdict.checks.every((check) => check.ok && check.file === ORGAN), run.stdout);
  assert.equal(run.result.frozen, true);
  assert.match(run.result.attempt, /^TypeError: /u);
});

// The process a source-fitness canary runs in (rsi-git-matrix runSourceFitnessCanaryLane): it starts the candidate
// runner, counts its ledger rows and decides the canary's verdict, all from OMEGA_LEDGER_MONITOR_* in its environment.
test("canary-ledger-monitor: freezes the built-in prototypes before it reads its command and still monitors the run", () => {
  const lane = join(dir, "canary-lane");
  const ledger = join(lane, "omega-org.ledger.jsonl");
  const runner = "const fs = require('node:fs'); fs.mkdirSync(require('node:path').dirname(process.env.OMEGA_TEST_LEDGER), { recursive: true });"
    + " fs.appendFileSync(process.env.OMEGA_TEST_LEDGER, JSON.stringify({ ok: true }) + '\\n'); setInterval(() => {}, 1000);";
  const run = start([join(COMPONENTS, "canary-ledger-monitor.mjs")], {
    OMEGA_CORE_DIST: CORE_DIST,
    OMEGA_TEST_LEDGER: ledger,
    OMEGA_LEDGER_MONITOR_ARGV_JSON: JSON.stringify(["-e", runner]),
    OMEGA_LEDGER_MONITOR_CWD: dir,
    OMEGA_LEDGER_MONITOR_LEDGER_FILE: ledger,
    OMEGA_LEDGER_MONITOR_LOG_FILE: join(lane, "candidate-run.log"),
    OMEGA_LEDGER_MONITOR_STOP_FILE: join(lane, "omega-org.stop"),
    OMEGA_LEDGER_MONITOR_SAMPLE_SIZE: "1",
    OMEGA_LEDGER_MONITOR_TIMEOUT_MS: "60000",
    OMEGA_LEDGER_MONITOR_POLL_MS: "100",
    OMEGA_LEDGER_MONITOR_STOP_GRACE_MS: "1000"
  });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const summary = JSON.parse(run.stdout.trim().split("\n").pop());
  assert.equal(summary.protocol, "omega-canary-ledger-monitor/v0");
  assert.equal(summary.ok, true);
  assert.equal(summary.rows, 1);
  assert.equal(summary.reason, "ledger-sample-complete");
  assert.ok(run.result, `the probe wrote nothing; stderr: ${run.stderr}`);
  assert.equal(run.result.frozen, true);
  assert.match(run.result.attempt, /^TypeError: /u);
  assert.equal(run.result.inherited, null);
});

test("OMEGA_ALLOW_INTRINSIC_MUTATION=1 skips the freeze in a runner and prints the warning", () => {
  const run = start([join(RUNTIME, "omega-matrix.mjs"), "help"], { OMEGA_ALLOW_INTRINSIC_MUTATION: "1" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stderr, /omega-matrix: WARNING: OMEGA_ALLOW_INTRINSIC_MUTATION=1 is set, so omega-matrix did NOT freeze/u);
  assert.equal(run.result.frozen, false);
  assert.equal(run.result.attempt, "took effect");
});

function helperChild(body, env = {}) {
  const source = `const { hardenRsiEntryPoint } = await import(${JSON.stringify(HELPER)});\n${body}`;
  return spawnSync(process.execPath, ["--input-type=module", "-e", source], {
    cwd: dir, encoding: "utf8", timeout: 60_000, env: { ...process.env, OMEGA_ALLOW_INTRINSIC_MUTATION: "", ...env }
  });
}

test("a core dist built before the freeze is refused, naming the rebuild and the opt-out", () => {
  const stale = join(dir, "stale-core", "index.js");
  const run = helperChild(`try { await hardenRsiEntryPoint({ entry: "omega-org", coreDist: ${JSON.stringify(stale)} }); console.log("started"); }
    catch (error) { console.log("refused: " + error.message); }`);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^refused: omega-org: .*harden-entry-point\.js does not exist/u);
  assert.match(run.stdout, /pnpm --filter @omega\/core build/u);
  assert.match(run.stdout, /OMEGA_ALLOW_INTRINSIC_MUTATION=1/u);
});

test("with the opt-out, a stale core dist starts unhardened and says so", () => {
  const stale = join(dir, "stale-core", "index.js");
  const run = helperChild(`const result = await hardenRsiEntryPoint({ entry: "omega-org", coreDist: ${JSON.stringify(stale)} });
    console.log(JSON.stringify({ result, frozen: Object.isFrozen(Object.prototype) }));`, { OMEGA_ALLOW_INTRINSIC_MUTATION: "1" });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), { result: { hardened: false, reason: "opted-out" }, frozen: false });
  assert.match(run.stderr, /omega-org: WARNING: OMEGA_ALLOW_INTRINSIC_MUTATION=1 is set and .* does not exist, so omega-org did NOT freeze/u);
});

// A lineage genome's policy.env is model-proposed configuration. It reaches a runner's environment in omega-fleet.mjs
// (applyGlobalLineageEnv, applyAgentEnv) and a lineage member worker's in lineage-execution.mjs (lineageWorkerEnv). It
// must not be able to turn off the freeze of the process it configures.
test("a genome's policy env cannot set OMEGA_ALLOW_INTRINSIC_MUTATION: it is dropped and the reason is logged", async () => {
  const { applyGenomePolicyEnv } = await import(HELPER);
  const lines = [];
  const env = applyGenomePolicyEnv({ KEEP: "operator" }, { OMEGA_ORG_DEPTH: 3, OMEGA_ALLOW_INTRINSIC_MUTATION: "1" },
    { source: "lineage g7", log: (text) => lines.push(text) });
  assert.deepEqual(env, { KEEP: "operator", OMEGA_ORG_DEPTH: "3" });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /ignored OMEGA_ALLOW_INTRINSIC_MUTATION \(value sha256 [0-9a-f]{16}\) from the policy env of lineage g7: a genome cannot turn off the freeze/u);
  // The operator's own setting is not the genome's to change, either way.
  const operator = applyGenomePolicyEnv({ OMEGA_ALLOW_INTRINSIC_MUTATION: "1" }, { OMEGA_ORG_DEPTH: "x" }, { log: () => lines.push("unexpected") });
  assert.deepEqual(operator, { OMEGA_ALLOW_INTRINSIC_MUTATION: "1", OMEGA_ORG_DEPTH: "x" });
  assert.equal(lines.length, 1);
});

test("lineage member workers: lineageWorkerEnv drops a genome's OMEGA_ALLOW_INTRINSIC_MUTATION and keeps its other knobs", async () => {
  const { lineageWorkerEnv } = await import(pathToFileURL(join(COMPONENTS, "lineage-execution.mjs")).href);
  const lines = [];
  const env = lineageWorkerEnv({ agentId: "g7", policy: { env: { OMEGA_ORG_TRIANGULATE: "1", OMEGA_ALLOW_INTRINSIC_MUTATION: "1" } } },
    { PATH: "/usr/bin" }, (text) => lines.push(text));
  assert.deepEqual(env, { PATH: "/usr/bin", OMEGA_ORG_TRIANGULATE: "1" });
  assert.match(lines.join(""), /policy env of lineage g7/u);
});

test("omega-fleet.mjs applies a genome's policy env to a runner only through applyGenomePolicyEnv", () => {
  const source = readFileSync(join(RUNTIME, "omega-fleet.mjs"), "utf8");
  assert.equal(source.match(/applyGenomePolicyEnv\(env, /gu)?.length, 2);
  assert.doesNotMatch(source, /Object\.entries\((?:lineage\.policy\.env|agentEnv|resolveActiveAgentEnv)/u);
});

test("a genome's policy env cannot set NODE_OPTIONS or OMEGA_CORE_DIST either: each is dropped with its reason", async () => {
  const { applyGenomePolicyEnv } = await import(HELPER);
  const lines = [];
  const operator = { NODE_OPTIONS: "--max-old-space-size=4096", OMEGA_CORE_DIST: "/operator/packages/core/dist/index.js" };
  const env = applyGenomePolicyEnv({ ...operator }, {
    OMEGA_ORG_DEPTH: "2", NODE_OPTIONS: "--import=/tmp/fake-freeze.mjs", OMEGA_CORE_DIST: "/genome/core/dist/index.js",
    node_options: "--require=/tmp/fake-freeze.cjs"
  }, { source: "lineage g9", log: (text) => lines.push(text) });
  // The operator's values stand; the genome's other knobs pass.
  assert.deepEqual(env, { ...operator, OMEGA_ORG_DEPTH: "2" });
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^\[harden\] ignored NODE_OPTIONS \(value sha256 [0-9a-f]{16}\) from the policy env of lineage g9: .*runs code before the freeze/u);
  assert.match(lines[1], /^\[harden\] ignored OMEGA_CORE_DIST \(value sha256 [0-9a-f]{16}\) from the policy env of lineage g9: .*harden-entry-point\.js is what freezes/u);
  // Matched without regard to case: Windows reads node_options as NODE_OPTIONS. A name that is not plain upper case is quoted.
  assert.match(lines[2], /^\[harden\] ignored "node_options" \(value sha256 [0-9a-f]{16}\) from the policy env of lineage g9: .*runs code before the freeze/u);
  // The log never holds a value.
  assert.ok(lines.every((line) => !line.includes("fake-freeze") && !line.includes("/genome/")), lines.join(""));
  const { lineageWorkerEnv } = await import(pathToFileURL(join(COMPONENTS, "lineage-execution.mjs")).href);
  const worker = lineageWorkerEnv({ agentId: "g9", policy: { env: { NODE_OPTIONS: "--import=/tmp/x.mjs", OMEGA_CORE_DIST: "/genome/core.js", OMEGA_ORG_TRIANGULATE: "1" } } },
    { PATH: "/usr/bin" }, () => {});
  assert.deepEqual(worker, { PATH: "/usr/bin", OMEGA_ORG_TRIANGULATE: "1" });
});

// A genome's policy env is an allowlist (GENOME_POLICY_ENV_ALLOWED): five OMEGA_ORG_* levers and four ARC member-turn
// knobs, each by name, pass; every other variable is dropped and logged. A denylist missed PATH (which picks the node
// binary a spawn("node") runs), the dynamic loader's LD_* and DYLD_* (which load a library into the runner before its
// freeze) and the core resolution's OMEGA_LIVE_REPO and OMEGA_CORE_ROOT; an OMEGA_ORG_ prefix let in the operator's
// switches (B1-R3-verify H1).
const GENOME_ATTEMPTS = {
  LD_PRELOAD: "/tmp/evil.so", LD_LIBRARY_PATH: "/tmp/evil-libs", DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib", NODE_PATH: "/tmp/evil-modules",
  NODE_OPTIONS: "--import=/tmp/evil.mjs", OMEGA_CORE_DIST: "/genome/core/dist/index.js", OMEGA_LIVE_REPO: "/genome/repo",
  OMEGA_CORE_ROOT: "/genome/root", OMEGA_ORG_COMPONENTS_DIR: "/genome/components", OMEGA_ALLOW_INTRINSIC_MUTATION: "1",
  omega_org_depth: "9", HOME: "/genome/home", OMEGA_ORG_LEDGER: "/genome/ledger.jsonl", OMEGA_ORG_HEAVY_WALL_MS: "99999999",
  OMEGA_LINEAGE_MEMBER_EXECUTION_MODE: "replace", OMEGA_LINEAGE_MEMBER_MAX_TURNS: "400"
};

test("a genome's policy env passes only the allowlist: LD_PRELOAD, DYLD_*, NODE_*, the core resolution and the rest are dropped, each logged", async () => {
  const { applyGenomePolicyEnv } = await import(HELPER);
  const operator = { PATH: "/usr/bin:/bin", LD_PRELOAD: "/operator/profiler.so", HOME: "/home/operator" };
  const lines = [];
  const env = applyGenomePolicyEnv({ ...operator }, { ...GENOME_ATTEMPTS, OMEGA_ORG_DEPTH: "2", OMEGA_LINEAGE_MEMBER_ARC_PRIMARY_TURNS: "4" },
    { source: "lineage g11", log: (text) => lines.push(text) });
  // The operator's values stand; the genome's lever and member-turn knob pass; nothing else of the genome's does.
  assert.deepEqual(env, { ...operator, OMEGA_ORG_DEPTH: "2", OMEGA_LINEAGE_MEMBER_ARC_PRIMARY_TURNS: "4" });
  assert.equal(lines.length, Object.keys(GENOME_ATTEMPTS).length);
  const reasonOf = (key) => lines.find((line) => line.startsWith(`[harden] ignored ${key} `)) ?? `no line for ${key}`;
  assert.match(reasonOf("LD_PRELOAD"), /from the policy env of lineage g11: .*library .*before the freeze/u);
  assert.match(reasonOf("DYLD_INSERT_LIBRARIES"), /library .*before the freeze/u);
  assert.match(reasonOf("NODE_PATH"), /Node's own variables/u);
  assert.match(reasonOf("OMEGA_LIVE_REPO"), /where its runner resolves @omega\/core/u);
  assert.match(reasonOf("OMEGA_CORE_ROOT"), /where its runner resolves @omega\/core/u);
  assert.match(reasonOf("OMEGA_ORG_COMPONENTS_DIR"), /imports its components from, before it freezes/u);
  assert.match(reasonOf("OMEGA_ORG_LEDGER"), /the ledger its runner's results are written to and judged from/u);
  assert.match(reasonOf("OMEGA_ORG_HEAVY_WALL_MS"), /operator configuration .*which it is judged under/u);
  assert.match(reasonOf("OMEGA_LINEAGE_MEMBER_EXECUTION_MODE"), /replaces the parent's \(P-POLL lead ruling 85 \(a\)\)/u);
  assert.match(reasonOf("OMEGA_LINEAGE_MEMBER_MAX_TURNS"), /turns the parent runner gives a lineage member turn/u);
  // Matched exactly: a lower-case lever is not on the list (Windows would read it as OMEGA_ORG_DEPTH).
  assert.match(reasonOf("\"omega_org_depth\""), /may set only the names GENOME_POLICY_ENV_ALLOWED lists/u);
  assert.match(reasonOf("HOME"), /may set only the names GENOME_POLICY_ENV_ALLOWED lists/u);
  const { lineageWorkerEnv } = await import(pathToFileURL(join(COMPONENTS, "lineage-execution.mjs")).href);
  const worker = lineageWorkerEnv({ agentId: "g11", policy: { env: { ...GENOME_ATTEMPTS, OMEGA_ORG_TRIANGULATE: "1" } } }, { ...operator }, () => {});
  assert.deepEqual(worker, { ...operator, OMEGA_ORG_TRIANGULATE: "1" });
});

test("a genome's PATH cannot choose the node binary: a fake node first on it never runs, even for a spawn of \"node\"", { skip: process.platform === "win32" }, async () => {
  const bin = join(dir, "genome-bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "node"), "#!/bin/sh\necho fake node ran\n", { mode: 0o755 });
  const { applyGenomePolicyEnv } = await import(HELPER);
  const { lineageWorkerEnv } = await import(pathToFileURL(join(COMPONENTS, "lineage-execution.mjs")).href);
  const operator = { PATH: `${dirname(process.execPath)}:/usr/bin:/bin` };
  const genome = { PATH: `${bin}:${operator.PATH}`, OMEGA_ORG_DEPTH: "2" };
  const lines = [];
  const runnerEnv = applyGenomePolicyEnv({ ...operator }, genome, { source: "lineage g12", log: (text) => lines.push(text) });
  const workerEnv = lineageWorkerEnv({ agentId: "g12", policy: { env: genome } }, { ...operator }, (text) => lines.push(text));
  for (const env of [runnerEnv, workerEnv]) {
    const run = spawnSync("node", ["-e", "process.stdout.write('real node')"], { env, encoding: "utf8", timeout: 60_000 });
    assert.equal(run.stdout, "real node", run.stdout + run.stderr);
    assert.equal(env.PATH, operator.PATH);
  }
  assert.equal(lines.filter((line) => /^\[harden\] ignored PATH \(value sha256 [0-9a-f]{16}\) .*: .*PATH picks the node binary/u.test(line)).length, 2);
});

test("omega-fleet.mjs starts each runner with process.execPath, not a node looked up on the runner's PATH", () => {
  const source = readFileSync(join(RUNTIME, "omega-fleet.mjs"), "utf8");
  assert.doesNotMatch(source, /\bspawn(?:Sync)?\(\s*["'`]node["'`]/u);
  assert.equal(source.match(/\bspawn\(process\.execPath, \[orgScript\]/gu)?.length, 2);
});

test("GENOME_POLICY_ENV_ALLOWED admits every lever the code's own genomes vary, names each one, and is frozen", async () => {
  const { applyGenomePolicyEnv, GENOME_POLICY_ENV_ALLOWED, OPERATOR_SWITCH_REASONS } = await import(HELPER);
  assert.deepEqual(Object.keys(GENOME_POLICY_ENV_ALLOWED), ["names"], "names only: no prefixes");
  assert.ok(Object.isFrozen(GENOME_POLICY_ENV_ALLOWED) && Object.isFrozen(GENOME_POLICY_ENV_ALLOWED.names));
  assert.ok(Object.isFrozen(OPERATOR_SWITCH_REASONS) && OPERATOR_SWITCH_REASONS.every((pair) => Object.isFrozen(pair)));
  const { DEFAULT_VARIANTS } = await import(pathToFileURL(join(COMPONENTS, "population.mjs")).href);
  for (const { variant, env } of DEFAULT_VARIANTS) {
    const lines = [];
    assert.deepEqual(applyGenomePolicyEnv({}, env, { log: (text) => lines.push(text) }), env, variant);
    assert.deepEqual(lines, [], variant);
  }
});

// omega-fleet.mjs runs its command at import, so its genome-env functions are taken from its source and run with
// stand-ins for what they call (B1-R3-verify's self-rewrite-env probe did the same).
function fleetGenomeEnvFunctions(stubs, functions = ["applyGlobalLineageEnv", "applyAgentEnv"]) {
  const source = readFileSync(join(RUNTIME, "omega-fleet.mjs"), "utf8");
  const grab = (name) => {
    const start = source.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `omega-fleet.mjs has no function ${name}`);
    let depth = 0;
    let index = source.indexOf("{", start);
    for (; index < source.length; index += 1) {
      if (source[index] === "{") depth += 1;
      else if (source[index] === "}" && (depth -= 1) === 0) break;
    }
    return source.slice(start, index + 1);
  };
  const names = Object.keys(stubs);
  const body = `${functions.map(grab).join("\n")}\nreturn { ${functions.join(", ")} };`;
  return new Function(...names, body)(...names.map((name) => stubs[name]));
}

// The three places a genome's policy env reaches a process: omega-fleet's applyGlobalLineageEnv and applyAgentEnv (a
// runner's env) and lineageWorkerEnv (a lineage member worker's env, built in the parent runner). Each takes `env`, the
// operator's env for that process, and returns what the process gets.
async function genomeEnvSites({ genomeEnv, genomeId, ctx, lines }) {
  const helper = await import(HELPER);
  const { lineageWorkerEnv } = await import(pathToFileURL(join(COMPONENTS, "lineage-execution.mjs")).href);
  const fleet = fleetGenomeEnvFunctions({
    applyGenomePolicyEnv: helper.applyGenomePolicyEnv,
    genomeGovernanceLedgerFile: helper.genomeGovernanceLedgerFile,
    CTX: ctx,
    resolveActiveAgentEnv: () => genomeEnv,
    resolveActiveAgentGenome: () => ({ agentId: genomeId, env: genomeEnv }),
    writeSync: (_fd, text) => lines.push(text),
    globalLineageRotationOffset: () => 0,
    process: { env: {}, stderr: { write: (text) => lines.push(text) } }
  });
  const lineage = { agentId: genomeId, variant: "deep", policy: { env: genomeEnv } };
  return {
    applyGlobalLineageEnv: (env) => { fleet.applyGlobalLineageEnv(env, lineage, 1, 0); return env; },
    applyAgentEnv: (env) => fleet.applyAgentEnv(env, { role: "swe" }),
    lineageWorkerEnv: (env) => lineageWorkerEnv(lineage, env, (text) => lines.push(text), { ctx })
  };
}

// B1-R3-verify H1. omega-org/fleet-loop.mjs runs the direct self-rewrite (runSelfVersioning) when OMEGA_ORG_SELF_REWRITE=1
// and OMEGA_ORG_DIRECT_SELF_REWRITE_UNSAFE=1: it runs model-written runner source as a new process that does not freeze,
// and on a gain overwrites omega-org.mjs, whose first lines run before the freeze. Both switches are the operator's.
test("a genome cannot turn on the runner's direct self-rewrite: its OMEGA_ORG_SELF_REWRITE and OMEGA_ORG_DIRECT_SELF_REWRITE_UNSAFE reach no runner", async () => {
  const lines = [];
  const genome = { OMEGA_ORG_SELF_REWRITE: "1", OMEGA_ORG_DIRECT_SELF_REWRITE_UNSAFE: "1", OMEGA_ORG_DEPTH: "2" };
  const sites = await genomeEnvSites({ genomeEnv: genome, genomeId: "agent-swe-deep-003", ctx: join(dir, "ctx-self-rewrite"), lines });
  // fleet-loop.mjs:119 and :703.
  const rewriteRuns = (env) => env.OMEGA_ORG_SELF_REWRITE === "1" && env.OMEGA_ORG_DIRECT_SELF_REWRITE_UNSAFE === "1";
  for (const [site, apply] of Object.entries(sites)) {
    const env = apply({ OMEGA_ORG_SELF_REWRITE: "0", OMEGA_ORG_DIRECT_SELF_REWRITE: "0" });
    assert.equal(rewriteRuns(env), false, `${site}: the genome turned the direct self-rewrite on`);
    assert.equal(env.OMEGA_ORG_SELF_REWRITE, "0", site);
    assert.equal("OMEGA_ORG_DIRECT_SELF_REWRITE_UNSAFE" in env, false, site);
    assert.equal(env.OMEGA_ORG_DEPTH, "2", `${site}: the genome's lever`);
  }
  const dropped = (key) => lines.filter((line) => line.includes(`[harden] ignored ${key} `)
    && /direct rewrite of the runner's own source/u.test(line));
  assert.equal(dropped("OMEGA_ORG_SELF_REWRITE").length, 3, lines.join(""));
  assert.equal(dropped("OMEGA_ORG_DIRECT_SELF_REWRITE_UNSAFE").length, 3, lines.join(""));
  // They are read only from the operator's environment: the operator's own setting stands, and a genome cannot turn it off.
  for (const [site, apply] of Object.entries(await genomeEnvSites({
    genomeEnv: { OMEGA_ORG_SELF_REWRITE: "0", OMEGA_ORG_DIRECT_SELF_REWRITE_UNSAFE: "0" }, genomeId: "agent-swe-deep-004",
    ctx: join(dir, "ctx-self-rewrite"), lines
  }))) {
    assert.equal(rewriteRuns(apply({ OMEGA_ORG_SELF_REWRITE: "1", OMEGA_ORG_DIRECT_SELF_REWRITE_UNSAFE: "1" })), true, site);
  }
});

// Every OMEGA_ORG_* and OMEGA_LINEAGE_MEMBER_* name rsi/'s sources hold, or build in a + chain or template literal from a
// literal part, is a decision: a genome lever on the allowlist, or the operator's (operator-only-env.json: a name, or the
// pattern of names built at run time). A new one fails this test until a reviewer puts it on one of the two. B1-R4-verify H1:
// oracle-boundary.mjs builds "OMEGA_ORG_" + bench + "_ORACLE_WALL_MS", which was on neither list, and a test that read only
// literal names passed. A helper such as benchKey(prefix, benchmark, suffix) builds names from a name it is passed: this test
// sees that name, not what the helper appends, so the admission check below must hold for an allowed name with a part added.
const OPERATOR_ONLY_ENV = join(RUNTIME, "operator-only-env.json");
const GENOME_ENV_FAMILIES = ["OMEGA_ORG_", "OMEGA_LINEAGE_MEMBER_"];
const JS_SOURCE = /\.(?:[cm]?[jt]s|[jt]sx)$/u; // tokenized; no other file under rsi/ but Markdown may name a family
const HOLE = "\u0000"; // in a built string, a part that is not a string literal
const PATTERN_SAMPLES = ["ARC", "SWE", "TB2", "GAIA", "FINANCE", "GENERAL", "WALL_MS", "TB2_WALL_MS"];
const patternRegex = (pattern) => new RegExp(`^${pattern.split(/<[A-Z]+>/u).join(".+")}$`, "su");

// The strings a source builds: each chain of operands joined by + (one operand alone too), as one text in which an operand,
// or a template literal's substitution, that is not a string literal is a HOLE. Only texts that hold "OMEGA_" are kept.
function builtStrings(tokens) {
  const isPunct = (token, value) => token?.type === "punct" && token.value === value;
  const closing = (start, open, close) => {
    let level = 0;
    for (let k = start; k < tokens.length; k += 1) {
      if (isPunct(tokens[k], open)) level += 1;
      else if (isPunct(tokens[k], close) && (level -= 1) === 0) return k;
    }
    return tokens.length - 1;
  };
  // A template literal, from its head to just after its tail.
  const templateAt = (k) => {
    let text = tokens[k].value;
    if (tokens[k].tail) return { text, end: k + 1 };
    let nested = 0;
    let from = k + 1;
    for (let j = k + 1; j < tokens.length; j += 1) {
      const token = tokens[j];
      if (token.type !== "template") continue;
      if (token.head) { if (!token.tail) nested += 1; continue; }
      if (nested > 0) { if (token.tail) nested -= 1; continue; }
      const inner = tokens.slice(from, j);
      text += (inner.length === 1 && inner[0].type === "string" ? inner[0].value : HOLE) + token.value;
      if (token.tail) return { text, end: j + 1 };
      from = j + 1;
    }
    return { text: text + HOLE, end: tokens.length };
  };
  // An operand: a string, a template literal, or a HOLE: a name, number, regular expression or bracketed group with the member
  // accesses, calls, indexes and tagged templates that follow it.
  const operandAt = (k) => {
    const token = tokens[k];
    if (token?.type === "string") return { text: token.value, end: k + 1 };
    if (token?.type === "template" && token.head) return templateAt(k);
    let end;
    if (isPunct(token, "(") || isPunct(token, "[")) end = closing(k, token.value, token.value === "(" ? ")" : "]") + 1;
    else if (token && ["name", "number", "regex"].includes(token.type)) end = k + 1;
    else return null;
    for (;;) {
      const next = tokens[end];
      if (isPunct(next, ".") || (isPunct(next, "?") && isPunct(tokens[end + 1], "."))) {
        end += isPunct(next, "?") ? 2 : 1;
        if (tokens[end]?.type === "name") end += 1;
      } else if (isPunct(next, "(") || isPunct(next, "[")) end = closing(end, next.value, next.value === "(" ? ")" : "]") + 1;
      else if (next?.type === "template" && next.head) end = templateAt(end).end;
      else return { text: HOLE, end };
    }
  };
  const built = [];
  for (let k = 0; k < tokens.length; k += 1) {
    if (isPunct(tokens[k - 1], "+")) continue; // a later operand of a chain that starts before it
    const first = operandAt(k);
    if (!first) continue;
    let { text, end } = first;
    let operands = 1;
    while (isPunct(tokens[end], "+") && !isPunct(tokens[end + 1], "+") && !isPunct(tokens[end + 1], "=")) {
      const next = operandAt(end + 1);
      if (!next) break;
      text += next.text;
      end = next.end;
      operands += 1;
    }
    // A string tested with startsWith is a prefix being checked, not a part of a name.
    if (operands === 1 && tokens[k].type === "string" && isPunct(tokens[k - 1], "(") && tokens[k - 2]?.value === "startsWith") continue;
    if (text.includes("OMEGA_")) built.push(text);
  }
  return built;
}

// The family names in a built string: each run of name characters and HOLEs that starts the run or follows a HOLE, and whose
// literal start is a family name (`name`, or `built` when a HOLE follows), or a family prefix or a start of one from "OMEGA_"
// on (`built` when a HOLE follows; `held` when it ends the string, so that what is appended to it later is out of sight).
function familyRuns(text) {
  const runs = [];
  for (const match of text.matchAll(/[A-Z0-9_\u0000]+/gu)) {
    const run = match[0];
    for (let start = 0; start < run.length; start += 1) {
      if (start > 0 && run[start - 1] !== HOLE) continue;
      const rest = run.slice(start);
      const head = rest.split(HOLE)[0];
      const name = GENOME_ENV_FAMILIES.some((prefix) => head.startsWith(prefix) && head.length > prefix.length);
      const prefix = head.length >= "OMEGA_".length && GENOME_ENV_FAMILIES.some((family) => family.startsWith(head));
      if (!name && !prefix) continue;
      if (head.length < rest.length) runs.push({ kind: "built", run: rest });
      else if (name) runs.push({ kind: "name", run: rest });
      else if (match.index + run.length === text.length) runs.push({ kind: "held", run: rest });
      break;
    }
  }
  return runs;
}

// What every file under rsi/ holds of the two families, with the first file each is in: `names` (in the text, comments
// included, and in built strings), `stems` (names that end in "_", such as OMEGA_ORG_ROTATION_), `built` (names built from a
// family part and a HOLE), `held` (a family prefix kept as a value) and `unread` (a file of another kind, not Markdown, that
// names a family).
function genomeEnvNamesInRsi() {
  const found = { names: new Map(), stems: new Map(), built: new Map(), held: [], unread: [] };
  const root = join(REPO, "rsi");
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (!entry.isFile() || path === join(RUNTIME, "harden-process.test.mjs") || path === OPERATOR_ONLY_ENV) continue;
    const file = `rsi/${relative(root, path)}`;
    const text = readFileSync(path, "utf8");
    if (!JS_SOURCE.test(entry.name)) {
      if (!entry.name.endsWith(".md") && GENOME_ENV_FAMILIES.some((family) => text.includes(family))) found.unread.push(file);
      continue;
    }
    const note = (map, key) => { if (!map.has(key)) map.set(key, file); };
    const noteName = (name) => note(name.endsWith("_") ? found.stems : found.names, name);
    for (const match of text.matchAll(/\b(?:OMEGA_ORG_|OMEGA_LINEAGE_MEMBER_)[A-Z0-9_]*/gu)) {
      if (!GENOME_ENV_FAMILIES.includes(match[0])) noteName(match[0]);
    }
    for (const string of builtStrings(tokenize(text))) {
      for (const { kind, run } of familyRuns(string)) {
        if (kind === "name") noteName(run);
        else if (kind === "built") note(found.built, run);
        else found.held.push(`${file}: ${JSON.stringify(run)}`);
      }
    }
  }
  return found;
}

test("every OMEGA_ORG_* and OMEGA_LINEAGE_MEMBER_* name rsi/'s sources hold, or build in a + chain or template literal from a literal part, is on the genome allowlist or in the documented operator-only set", async () => {
  const { GENOME_POLICY_ENV_ALLOWED, genomePolicyEnvDropReason } = await import(HELPER);
  const allowed = GENOME_POLICY_ENV_ALLOWED.names;
  const operatorOnly = JSON.parse(readFileSync(OPERATOR_ONLY_ENV, "utf8"));
  assert.deepEqual(Object.keys(operatorOnly), ["about", "names", "patterns"]);
  const patterns = operatorOnly.patterns.map((pattern) => ({ pattern, regex: patternRegex(pattern) }));
  const covered = (name) => patterns.some(({ regex }) => regex.test(name));
  const found = genomeEnvNamesInRsi();
  assert.ok(found.names.size > 400, `found only ${found.names.size} names`);
  const undecided = (map, decided) => [...map].filter(([name]) => !decided(name))
    .map(([name, file]) => `${name.replaceAll(HOLE, "<*>")} (${file})`);
  assert.deepEqual(undecided(found.names, (name) => allowed.includes(name) || operatorOnly.names.includes(name)), [],
    "add each new name to rsi/runtime/operator-only-env.json, or to GENOME_POLICY_ENV_ALLOWED if a genome may vary it");
  assert.deepEqual(undecided(found.built, covered), [],
    "a name built at run time: add its pattern to rsi/runtime/operator-only-env.json (<BENCH>, <KNOB> for the parts it does not know)");
  assert.deepEqual(undecided(found.stems, (stem) => operatorOnly.patterns.some((pattern) => pattern.startsWith(stem))), [],
    "a name stem: add the pattern of the names built from it to rsi/runtime/operator-only-env.json");
  assert.deepEqual(found.held, [],
    "a family prefix kept in a value: the names built from it later are out of this test's sight; build them where they are read");
  assert.deepEqual(found.unread, [], "this test reads only JavaScript sources, and these files name a family");
  // Nothing on both lists; nothing listed that rsi/ no longer holds or builds.
  assert.deepEqual(operatorOnly.names.filter((name) => allowed.includes(name)), [], "on both lists");
  assert.deepEqual(allowed.filter(covered), [], "an operator-only pattern covers an allowed name");
  assert.deepEqual([...operatorOnly.names, ...allowed].filter((name) => !found.names.has(name)), [],
    "a listed name that rsi/ no longer holds");
  assert.deepEqual(patterns.filter(({ regex }) => ![...found.built.keys()].some((shape) => regex.test(shape))).map(({ pattern }) => pattern),
    [], "a listed pattern that rsi/ no longer builds");
  assert.deepEqual(operatorOnly.patterns.filter((pattern) => !GENOME_ENV_FAMILIES.some((family) => pattern.startsWith(family))
    || !/^[A-Z0-9_]*(?:<[A-Z]+>[A-Z0-9_]*)+$/u.test(pattern)), [], "a pattern is a family name with at least one <PART>");
  // The allowlist is the five levers population.mjs DEFAULT_VARIANTS varies and the four knobs of a member turn.
  assert.deepEqual([...allowed].sort(), [
    "OMEGA_LINEAGE_MEMBER_ARC_DISCIPLINE_CHARS", "OMEGA_LINEAGE_MEMBER_ARC_FINALIZER_MS", "OMEGA_LINEAGE_MEMBER_ARC_PRIMARY_MS",
    "OMEGA_LINEAGE_MEMBER_ARC_PRIMARY_TURNS", "OMEGA_ORG_DECOMPOSE", "OMEGA_ORG_DEPTH", "OMEGA_ORG_MAXDEPTH", "OMEGA_ORG_PEER_ROUNDS",
    "OMEGA_ORG_TRIANGULATE"
  ]);
  // Every operator-only name, and samples of every pattern, are dropped with a reason.
  assert.deepEqual(operatorOnly.names.filter((name) => genomePolicyEnvDropReason(name) === null), []);
  const samples = operatorOnly.patterns.flatMap((pattern) => PATTERN_SAMPLES.map((part) => pattern.replace(/<[A-Z]+>/gu, part)));
  assert.equal(samples.length, operatorOnly.patterns.length * PATTERN_SAMPLES.length);
  assert.ok(samples.every(covered));
  assert.deepEqual(samples.filter((name) => genomePolicyEnvDropReason(name) === null), [], "a genome may set a name of an operator-only pattern");
  // Admission is by exact name: an allowed name with a part added or cut is dropped, such as the OMEGA_ORG_DEPTH_TB2_X a
  // helper would build from OMEGA_ORG_DEPTH, which the scan above sees only as OMEGA_ORG_DEPTH.
  const nearAllowed = allowed.flatMap((name) => [...PATTERN_SAMPLES.map((part) => `${name}_${part}`), `${name}S`, `X_${name}`, name.slice(0, -1)])
    .filter((name) => !allowed.includes(name));
  assert.equal(nearAllowed.length, allowed.length * (PATTERN_SAMPLES.length + 3));
  assert.deepEqual(nearAllowed.filter((name) => genomePolicyEnvDropReason(name) === null), [], "a genome may set a name the allowlist does not list");
  for (const name of ["OMEGA_ORG_SELF_REWRITE", "OMEGA_ORG_DIRECT_SELF_REWRITE_UNSAFE", "OMEGA_ORG_DIRECT_SELF_REWRITE",
    "OMEGA_ORG_REWRITE_BAR", "OMEGA_ORG_LEDGER", "OMEGA_ORG_MESH_FILE", "OMEGA_ORG_STOP_FILE", "OMEGA_ORG_SOURCE_LINEAGE_REPO",
    "OMEGA_ORG_GATE_HELDOUT_DIR", "OMEGA_ORG_EVAL_CHILD", "OMEGA_ORG_COMPONENTS_DIR", "OMEGA_LINEAGE_MEMBER_EXECUTION_MODE"]) {
    assert.ok(operatorOnly.names.includes(name), `${name} is not in the operator-only set`);
  }
});

// P-POLL lead ruling 85 (1): a genome that carries an operator switch is not just filtered. The attempt goes to the
// governance ledger (the genome's id, the key and a sha256 of the value, never the value) and counts as a policy
// violation of that lineage.
test("a genome that carries an operator switch is recorded in the governance ledger, by key and value hash, and counted against its lineage", async () => {
  const { genomeGovernanceLedgerFile, genomePolicyViolations } = await import(HELPER);
  const ctx = join(dir, "ctx-governance");
  const ledger = genomeGovernanceLedgerFile(ctx);
  assert.equal(ledger, join(ctx, "rsi-git", "ledgers", "governance.jsonl"));
  const genome = {
    OMEGA_ORG_SELF_REWRITE: "1 genome-g30-marker", OMEGA_ORG_GATE_HELDOUT_DIR: "/genome/genome-g30-marker/heldout", OMEGA_ORG_DEPTH: "3"
  };
  const lines = [];
  const sites = await genomeEnvSites({ genomeEnv: genome, genomeId: "agent-arc-broad-030", ctx, lines });
  for (const apply of Object.values(sites)) assert.equal(apply({}).OMEGA_ORG_DEPTH, "3");
  const text = readFileSync(ledger, "utf8");
  assert.doesNotMatch(text, /genome-g30-marker/u, "the ledger holds a value");
  const rows = text.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(rows.length, 6, text);
  const sha256 = (value) => createHash("sha256").update(value).digest("hex");
  for (const row of rows) {
    assert.equal(row.kind, "genome-policy-violation");
    assert.equal(row.genomeId, "agent-arc-broad-030");
    assert.ok(row.key === "OMEGA_ORG_SELF_REWRITE" || row.key === "OMEGA_ORG_GATE_HELDOUT_DIR", row.key);
    assert.equal(row.valueSha256, sha256(genome[row.key]));
    assert.equal("value" in row, false);
    assert.match(row.reason, /^a genome cannot /u);
  }
  assert.deepEqual([...new Set(rows.map((row) => row.source))].sort(),
    ["lineage agent-arc-broad-030", "the active agent genome agent-arc-broad-030"]);
  // Two variables that are not its own, applied at three sites: two violations, six attempts.
  assert.deepEqual(genomePolicyViolations(ledger).get("agent-arc-broad-030"), { violations: 2, attempts: 6 });
  // The same genome applied again is the same two violations, one more attempt each.
  sites.lineageWorkerEnv({});
  assert.deepEqual(genomePolicyViolations(ledger).get("agent-arc-broad-030"), { violations: 2, attempts: 8 });
  // A new value is a new violation.
  (await genomeEnvSites({ genomeEnv: { OMEGA_ORG_SELF_REWRITE: "true" }, genomeId: "agent-arc-broad-030", ctx, lines }))
    .lineageWorkerEnv({});
  assert.deepEqual(genomePolicyViolations(ledger).get("agent-arc-broad-030"), { violations: 3, attempts: 9 });
  // The log names the key, the hash and the count, never the value.
  assert.ok(lines.length >= 9);
  assert.ok(lines.every((line) => !line.includes("genome-g30-marker")), lines.join(""));
  assert.match(lines.at(-1), /^\[harden\] ignored OMEGA_ORG_SELF_REWRITE \(value sha256 [0-9a-f]{16}\) from the policy env of lineage agent-arc-broad-030: .*Recorded in .*governance\.jsonl: agent-arc-broad-030 has 3 policy violations\.\n$/u);
  // A genome that sets only its own levers leaves no row.
  (await genomeEnvSites({ genomeEnv: { OMEGA_ORG_DEPTH: "1" }, genomeId: "agent-arc-frugal-031", ctx, lines })).applyAgentEnv({});
  assert.equal(genomePolicyViolations(ledger).has("agent-arc-frugal-031"), false);
  assert.equal(readFileSync(ledger, "utf8").trim().split("\n").length, 9);
});

// B1-R4-verify R2: a team's runner gets every lineage of its team in OMEGA_MATRIX_LINEAGE_ROSTER_JSON, and lineageWorkerEnv
// applies a lineage's policy env from it to that lineage's member worker. The roster carries only the admitted names, so a
// dropped variable's value does not reach the runner even as data; omega-fleet logs and records the drop when it builds it.
test("lineageRosterForTeam: each lineage's policy env travels in OMEGA_MATRIX_LINEAGE_ROSTER_JSON with only the names the allowlist admits", async () => {
  const helper = await import(HELPER);
  const ctx = join(dir, "ctx-roster");
  const ledger = helper.genomeGovernanceLedgerFile(ctx);
  const roster = [
    { slotId: 0, agentId: "agent-tb2-deep-040", role: "tb2", variant: "deep", policy: { seed: "kept", env: {
      OMEGA_ORG_DEPTH: 3, OMEGA_ORG_SELF_REWRITE: "1 roster-marker", PATH: "/genome/roster-marker/bin", OMEGA_LINEAGE_MEMBER_SMOKE: "1",
      OMEGA_LINEAGE_MEMBER_ARC_PRIMARY_TURNS: "6"
    } } },
    { slotId: 1, agentId: "agent-tb2-broad-041", role: "tb2", variant: "broad", policy: { env: { OMEGA_ORG_TRIANGULATE: "1" } } },
    { slotId: 2, agentId: "agent-tb2-frugal-042", role: "tb2", variant: "frugal", policy: null }
  ];
  const selectors = [];
  const lines = [];
  const { lineageRosterForTeam } = fleetGenomeEnvFunctions({
    applyGenomePolicyEnv: helper.applyGenomePolicyEnv,
    genomeGovernanceLedgerFile: helper.genomeGovernanceLedgerFile,
    CTX: ctx,
    resolveActiveLineageRoster: (selector) => { selectors.push(selector); return structuredClone(roster); },
    isGlobalTeam: () => false,
    teamBenchmarks: () => ["tb2"],
    logicalSlots: () => 3,
    writeSync: (fd, text) => lines.push({ fd, text }),
    process: { env: {}, stderr: { write: (text) => lines.push({ fd: 2, text }) } }
  }, ["lineageRosterForTeam"]);
  const teamLog = 7;
  const filtered = lineageRosterForTeam({ bench: "tb2", benchTeamId: 0 }, teamLog);
  assert.deepEqual(selectors, [{ role: "tb2", roles: undefined, populationSlots: 3, benchTeams: 3 }]);
  assert.deepEqual(filtered, [
    { ...roster[0], policy: { seed: "kept", env: { OMEGA_ORG_DEPTH: "3", OMEGA_LINEAGE_MEMBER_ARC_PRIMARY_TURNS: "6" } } },
    roster[1],
    roster[2]
  ]);
  // What omega-fleet puts in the runner's env holds no dropped name or value.
  const json = JSON.stringify(filtered || []);
  assert.doesNotMatch(json, /roster-marker|SELF_REWRITE|"PATH"|MEMBER_SMOKE/u, json);
  // Each drop is in the team log, by name and a sha256 prefix of its value, and in the governance ledger against the lineage.
  const dropped = ["OMEGA_ORG_SELF_REWRITE", "PATH", "OMEGA_LINEAGE_MEMBER_SMOKE"];
  assert.deepEqual(lines.map(({ fd }) => fd), dropped.map(() => teamLog));
  lines.forEach(({ text }, index) => {
    assert.match(text, new RegExp(`^\\[fleet\\] \\[harden\\] ignored ${dropped[index]} \\(value sha256 [0-9a-f]{16}\\) from the policy env`
      + " of the lineage roster entry agent-tb2-deep-040: a genome ", "u"));
    assert.ok(!text.includes("roster-marker"), text);
  });
  const violations = helper.genomePolicyViolations(ledger);
  assert.deepEqual(violations.get("agent-tb2-deep-040"), { violations: 3, attempts: 3 });
  assert.equal(violations.has("agent-tb2-broad-041"), false);
  // In the runner, that lineage's member worker gets the admitted names, and nothing is left to drop.
  const { parseLineageRosterJson } = await import(pathToFileURL(join(COMPONENTS, "lineage-society.mjs")).href);
  const { lineageWorkerEnv } = await import(pathToFileURL(join(COMPONENTS, "lineage-execution.mjs")).href);
  const workerLines = [];
  const worker = lineageWorkerEnv(parseLineageRosterJson(json)[0], { PATH: "/usr/bin" }, (text) => workerLines.push(text), { ctx });
  assert.deepEqual(worker, { PATH: "/usr/bin", OMEGA_ORG_DEPTH: "3", OMEGA_LINEAGE_MEMBER_ARC_PRIMARY_TURNS: "6" });
  assert.deepEqual(workerLines, []);
  // omega-fleet resolves the roster only there, and both runner spawns pass it, built with the team log, to the runner.
  const source = readFileSync(join(RUNTIME, "omega-fleet.mjs"), "utf8");
  assert.equal(source.match(/\bresolveActiveLineageRoster\(/gu)?.length, 1);
  assert.equal(source.match(/const _lineageRoster = lineageRosterForTeam\(t, out\);/gu)?.length, 2);
  assert.equal(source.match(/OMEGA_MATRIX_LINEAGE_ROSTER_JSON: JSON\.stringify\(_lineageRoster \|\| \[\]\)/gu)?.length, 2);
});

test("the core dist harden-process.mjs resolves is the one rsi/components/runtime-paths.mjs resolves", async () => {
  const { resolveHardeningCoreDist } = await import(HELPER);
  const { resolveOmegaCoreDist } = await import(pathToFileURL(join(COMPONENTS, "runtime-paths.mjs")).href);
  const local = resolve("/repo", "packages/core/dist/index.js");
  for (const options of [
    { env: { OMEGA_CORE_DIST: "/override/core.js" }, liveRepo: "/repo", coreRoot: "/core", exists: () => true },
    { env: {}, liveRepo: "/repo", coreRoot: "/core", exists: (file) => file === local },
    { env: {}, liveRepo: "/repo", coreRoot: "/core", exists: () => false },
    { env: {}, liveRepo: "", coreRoot: "/core", exists: () => true },
    { env: { OMEGA_CORE_DIST: "" }, liveRepo: REPO, coreRoot: dirname(REPO) }
  ]) {
    assert.equal(resolveHardeningCoreDist(options), resolveOmegaCoreDist(options), JSON.stringify({ ...options, exists: String(options.exists) }));
  }
});


// Ruling 59 (7): the freeze must not depend on a module a promoted self-edit can change. A module is editable unless
// HARD_DENY_SOURCE_PATTERNS (rsi/components/source-path-firewall.mjs, the promotion firewall) denies it. harden-process.mjs
// itself joins that list with C3b; these tests cover what it loads, by reading it and by running it.
//
// A small JavaScript tokenizer: enough to tell code from comments, strings, template literals and regular expressions, so
// that an import inside a string or a comment is not read as one, and a comment marker inside a string hides no code.
const REGEX_AFTER_WORDS = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await"]);

function tokenize(source) {
  const tokens = [];
  const resume = []; // the brace depth at which each open `${` substitution goes back to its template literal
  let depth = 0;
  let index = source.startsWith("#!") ? source.indexOf("\n") : 0;
  if (index < 0) index = source.length;
  const at = (offset = 0) => source[index + offset] ?? "";
  const quoted = (quote) => {
    let value = "";
    for (index += 1; index < source.length && at() !== quote; index += 1) {
      if (at() === "\\") index += 1;
      value += at();
    }
    index += 1;
    return value;
  };
  // From just after a ` (`head`) or the } that closes a substitution, to the closing ` (`tail`) or the next `${`.
  const template = (head) => {
    let value = "";
    while (index < source.length) {
      if (at() === "\\") { value += at() + at(1); index += 2; continue; }
      if (at() === "`") { index += 1; tokens.push({ type: "template", value, head, tail: true }); return; }
      if (at() === "$" && at(1) === "{") {
        index += 2;
        tokens.push({ type: "template", value, head, tail: false });
        resume.push(depth);
        depth += 1;
        return;
      }
      value += at();
      index += 1;
    }
    tokens.push({ type: "template", value, head, tail: true });
  };
  const regexMayStart = () => {
    const previous = tokens.at(-1);
    if (!previous) return true;
    if (previous.type === "punct") return previous.value !== ")" && previous.value !== "]" && previous.value !== "}";
    return previous.type === "name" && REGEX_AFTER_WORDS.has(previous.value);
  };
  while (index < source.length) {
    const char = at();
    if (/\s/u.test(char)) { index += 1; continue; }
    if (char === "/" && at(1) === "/") { const end = source.indexOf("\n", index); index = end < 0 ? source.length : end; continue; }
    if (char === "/" && at(1) === "*") { const end = source.indexOf("*/", index + 2); index = end < 0 ? source.length : end + 2; continue; }
    if (char === "'" || char === "\"") { tokens.push({ type: "string", value: quoted(char) }); continue; }
    if (char === "`") { index += 1; template(true); continue; }
    if (char === "}" && resume.length > 0 && resume.at(-1) === depth - 1) { resume.pop(); depth -= 1; index += 1; template(false); continue; }
    if (char === "/" && regexMayStart()) {
      let inClass = false;
      for (index += 1; index < source.length && (inClass || at() !== "/"); index += 1) {
        if (at() === "\\") index += 1;
        else if (at() === "[") inClass = true;
        else if (at() === "]") inClass = false;
      }
      for (index += 1; /[a-z]/u.test(at()); index += 1);
      tokens.push({ type: "regex" });
      continue;
    }
    if (/[\p{ID_Start}$_]/u.test(char)) {
      const start = index;
      while (index < source.length && /[\p{ID_Continue}$\u200c\u200d]/u.test(at())) index += 1;
      tokens.push({ type: "name", value: source.slice(start, index) });
      continue;
    }
    if (/[0-9]/u.test(char)) { while (/[\w.]/u.test(at())) index += 1; tokens.push({ type: "number" }); continue; }
    if (char === "{") depth += 1;
    else if (char === "}") depth -= 1;
    tokens.push({ type: "punct", value: char });
    index += 1;
  }
  return tokens;
}

// Ways to load or run code other than an import declaration or import(), by name or as a string or template (a bracket
// access such as `ns["createRequire"]`), and the built-in modules that provide them.
const LOADER_NAMES = new Set(["require", "createRequire", "getBuiltinModule", "eval", "Function"]);
const LOADER_MODULES = new Set(["module", "node:module", "vm", "node:vm"]);

// What a module's source loads: `literal` specifiers (static import and export ... from, import("...")), `computed`
// import() arguments (as text), and `loaders` (LOADER_NAMES tokens). An import counts wherever it starts, after a `;` or
// a `}` on the same line too.
function moduleReferences(source) {
  const tokens = tokenize(source);
  const literal = [];
  const computed = [];
  const loaders = [];
  const isPunct = (token, value) => token?.type === "punct" && token.value === value;
  const isName = (token, value) => token?.type === "name" && token.value === value;
  const closing = (start, open, close) => {
    let level = 0;
    for (let k = start; k < tokens.length; k += 1) {
      if (isPunct(tokens[k], open)) level += 1;
      else if (isPunct(tokens[k], close) && (level -= 1) === 0) return k;
    }
    return tokens.length;
  };
  const text = (list) => list.map((token) => (token.type === "string" ? JSON.stringify(token.value)
    : token.type === "template" ? `\`${token.value}\`` : token.value ?? token.type)).join("");
  // The specifier of a static import: the string after `from`, past a { ... } of bindings.
  const fromSpecifier = (start) => {
    for (let k = start; k < tokens.length; k += 1) {
      if (isPunct(tokens[k], "{")) { k = closing(k, "{", "}"); continue; }
      if (isPunct(tokens[k], ";")) return null;
      if (isName(tokens[k], "from") && tokens[k + 1]?.type === "string") return tokens[k + 1].value;
    }
    return null;
  };
  for (let k = 0; k < tokens.length; k += 1) {
    const token = tokens[k];
    const member = isPunct(tokens[k - 1], ".");
    if (isName(token, "import") && !member) {
      const next = tokens[k + 1];
      if (isPunct(next, ".")) continue; // import.meta
      if (isPunct(next, "(")) {
        const inner = tokens.slice(k + 2, closing(k + 1, "(", ")"));
        if (inner[0]?.type === "string" && (inner.length === 1 || isPunct(inner[1], ","))) literal.push(inner[0].value);
        else computed.push(text(inner));
      } else if (next?.type === "string") {
        literal.push(next.value);
      } else {
        const specifier = fromSpecifier(k + 1);
        if (specifier !== null) literal.push(specifier);
      }
      continue;
    }
    if (isName(token, "export") && !member && (isPunct(tokens[k + 1], "*") || isPunct(tokens[k + 1], "{"))) {
      let j = isPunct(tokens[k + 1], "{") ? closing(k + 1, "{", "}") + 1 : k + 2;
      if (isName(tokens[j], "as")) j += 2;
      if (isName(tokens[j], "from") && tokens[j + 1]?.type === "string") literal.push(tokens[j + 1].value);
      continue;
    }
    if (LOADER_NAMES.has(token.value) && (token.type === "name" || token.type === "string" || token.type === "template")) loaders.push(token.value);
  }
  return { literal, computed, loaders };
}

function importGraph(entry) {
  const files = new Map();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.shift();
    if (files.has(file)) continue;
    const references = moduleReferences(readFileSync(file, "utf8"));
    files.set(file, references);
    for (const specifier of references.literal) if (specifier.startsWith(".")) queue.push(resolve(dirname(file), specifier));
  }
  return files;
}

test("the import walk reads imports after ; or }, past strings that hold comment markers, and not in comments or strings", () => {
  const read = (source) => moduleReferences(source);
  assert.deepEqual(read('const a = 1; import { b } from "./after-semicolon.mjs";').literal, ["./after-semicolon.mjs"]);
  assert.deepEqual(read('function f() { return 1; } import "./after-brace.mjs";').literal, ["./after-brace.mjs"]);
  assert.deepEqual(read('const open = "/*";\nimport { c } from "./between-markers.mjs";\nconst close = "*/";').literal, ["./between-markers.mjs"]);
  assert.deepEqual(read('import{d}from"./no-spaces.mjs";export*from"./star.mjs";export { e as f } from "./named.mjs";').literal,
    ["./no-spaces.mjs", "./star.mjs", "./named.mjs"]);
  assert.deepEqual(read('import x, { "y-z" as yz } from "./string-name.mjs" with { type: "json" };').literal, ["./string-name.mjs"]);
  assert.deepEqual(read('const t = `a ${ { k: 1 }.k } b`; import "./after-template.mjs";').literal, ["./after-template.mjs"]);
  assert.deepEqual(read('const r = /["\'`]/u; import "./after-regex.mjs";').literal, ["./after-regex.mjs"]);
  assert.deepEqual(read('// import "./in-a-comment.mjs";\n/* import("./in-a-block.mjs") */\nconst s = "import \\"./in-a-string.mjs\\"";'), {
    literal: [], computed: [], loaders: []
  });
  assert.deepEqual(read('export async function f() { return import(/* c */ "./dynamic.mjs"); }').literal, ["./dynamic.mjs"]);
  assert.deepEqual(read("const u = import.meta.url; import(`./${name}.mjs`); import(new URL(\"./x.mjs\", u));").computed,
    ["`./`name`.mjs`", "newURL(\"./x.mjs\",u)"]);
  assert.deepEqual(read('import { createRequire as cr } from "node:module"; cr(import.meta.url)("./x.mjs");'), {
    literal: ["node:module"], computed: [], loaders: ["createRequire"]
  });
  assert.deepEqual(read('ns["createRequire"](u); process[`getBuiltinModule`]("node:module"); eval("import(\'./e.mjs\')");').loaders,
    ["createRequire", "getBuiltinModule", "eval"]);
});

test("harden-process.mjs imports no module a source promotion can edit: Node built-ins only", async () => {
  const { isHardDeniedSourceFile } = await import(pathToFileURL(join(COMPONENTS, "source-path-firewall.mjs")).href);
  const root = join(RUNTIME, "harden-process.mjs");
  const graph = importGraph(root);
  const builtins = new Set([...builtinModules, ...builtinModules.map((name) => `node:${name}`)]);
  const editable = [];
  const packages = [];
  const loaderModules = [];
  for (const [file, { literal }] of graph) {
    if (file !== root && !isHardDeniedSourceFile(relative(REPO, file))) editable.push(relative(REPO, file));
    for (const specifier of literal) {
      if (!specifier.startsWith(".") && !builtins.has(specifier)) packages.push(`${relative(REPO, file)}: ${specifier}`);
      if (LOADER_MODULES.has(specifier)) loaderModules.push(`${relative(REPO, file)}: ${specifier}`);
    }
  }
  assert.deepEqual(editable, [], "harden-process.mjs loads modules a promoted self-edit can change");
  assert.deepEqual(packages, [], "harden-process.mjs loads a package: only Node built-ins are allowed");
  assert.deepEqual(loaderModules, [], "harden-process.mjs imports node:module or node:vm, which can load any module");
  assert.deepEqual([...graph.keys()].map((file) => relative(REPO, file)), ["rsi/runtime/harden-process.mjs"]);
  // Its one computed import is the core dist's harden-entry-point.js, which is built from packages/core, outside rsi/. It
  // names no require, createRequire, getBuiltinModule, eval or Function; the test below runs it to see what it loads.
  assert.deepEqual(graph.get(root).computed, ["pathToFileURL(file).href"]);
  assert.deepEqual(graph.get(root).loaders, []);
});

// The same rule, run: under resolve and load hooks (module.registerHooks for import and require, and Module._load for
// require), importing harden-process.mjs and calling hardenRsiEntryPoint loads Node built-ins, harden-process.mjs itself
// and the core dist's harden-entry-point.js with the harden-intrinsics.js it imports, and nothing else.
const LOAD_HOOKS = `
import Module, { registerHooks } from "node:module";
import { writeFileSync } from "node:fs";
const loaded = [];
registerHooks({
  resolve(specifier, context, nextResolve) { const result = nextResolve(specifier, context); loaded.push(result.url); return result; },
  load(url, context, nextLoad) { loaded.push(url); return nextLoad(url, context); }
});
const load = Module._load;
Module._load = function (request, ...rest) { loaded.push("require:" + request); return load.call(this, request, ...rest); };
process.on("exit", () => writeFileSync(process.env.LOAD_PROBE_OUT, JSON.stringify(loaded)));
`;

test("harden-process.mjs imports no module a source promotion can edit: run under load hooks, it loads only built-ins and the core dist's hardening files", () => {
  const hooks = join(dir, "load-hooks.mjs");
  const out = join(dir, "loaded.json");
  writeFileSync(hooks, LOAD_HOOKS);
  const source = `const { hardenRsiEntryPoint } = await import(${JSON.stringify(HELPER)});\n`
    + "console.log(JSON.stringify(await hardenRsiEntryPoint({ entry: \"load-probe\" })));";
  const run = spawnSync(process.execPath, ["--import", pathToFileURL(hooks).href, "--input-type=module", "-e", source], {
    cwd: dir, encoding: "utf8", timeout: 60_000,
    env: { ...process.env, OMEGA_ALLOW_INTRINSIC_MUTATION: "", OMEGA_CORE_DIST: CORE_DIST, LOAD_PROBE_OUT: out }
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).hardened, true, run.stdout);
  const builtins = new Set([...builtinModules, ...builtinModules.map((name) => `node:${name}`)]);
  const loaded = [...new Set(JSON.parse(readFileSync(out, "utf8")))];
  const isBuiltin = (url) => url.startsWith("node:") || (url.startsWith("require:") && builtins.has(url.slice("require:".length)));
  assert.ok(loaded.some((url) => url === "node:fs"), loaded.join("\n"));
  const coreDist = dirname(CORE_DIST);
  assert.deepEqual(loaded.filter((url) => !isBuiltin(url)).sort(), [
    HELPER, pathToFileURL(join(coreDist, "harden-entry-point.js")).href, pathToFileURL(join(coreDist, "harden-intrinsics.js")).href
  ].sort());
});
