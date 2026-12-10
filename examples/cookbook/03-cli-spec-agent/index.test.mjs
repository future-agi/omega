// Keyless test for cookbook 03. Run: node --test examples/cookbook/03-cli-spec-agent/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { SAMPLE_INPUT, SCAFFOLD_STEPS, cliEnv, copyAgent, gateSteps, omega, runGate, scaffoldProject } from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const writeJson = (file, value) => writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
const stepOf = (gate, name) => gate.results.find((result) => result.step === name);

test("the committed spec passes every gate step with the exit code CI expects", () => {
  const gate = runGate({ dir: copyAgent(), steps: gateSteps() });
  assert.deepEqual(gate.results.map((result) => [result.step, result.exit]), [["validate", 0], ["run", 0], ["eval", 0], ["contract", 0]]);
  assert.equal(gate.ok, true);

  assert.equal(stepOf(gate, "validate").stdout, "AgentSpec valid: omega.agent.json\n");
  // `omega run` without --backend always runs on the built-in echo model, which repeats the input.
  assert.equal(stepOf(gate, "run").stdout, `Echo: ${SAMPLE_INPUT}\n`);

  const evalOut = stepOf(gate, "eval").stdout;
  assert.match(evalOut, /^Provider: echo$/m);
  assert.match(evalOut, /^Result: passed \(2\/2 cases, score 1\.000\)$/m);
  assert.match(evalOut, /^- keeps-every-change: passed score=1\.000 /m);
  assert.match(evalOut, /^- keeps-a-single-change: passed score=1\.000 /m);

  // The release policy passes with a warning (no tools declared), and the contract version is written.
  const contract = stepOf(gate, "contract");
  assert.match(contract.stdout, /^Omega contract policy: warned$/m);
  assert.match(contract.stdout, /^Policy: release \(Release Contract Policy\)$/m);
  assert.match(contract.stdout, /^- WARNING tools\.empty \$\.tools: /m);
  assert.match(contract.stdout, /^Sandbox: local\/none$/m);
  const versionFile = join(gate.dir, ".omega/contract.json");
  assert.equal(existsSync(versionFile), true);
  const version = readJson(versionFile);
  assert.equal(version.agentId, "release-notes");
  assert.match(contract.stdout, new RegExp(`^Fingerprint: ${version.fingerprint}$`, "m"));
  // The written version is a baseline a later build can compare against.
  const diff = omega(["contract", "--spec", "omega.agent.json", "--diff-from", ".omega/contract.json"], { cwd: gate.dir });
  assert.equal(diff.exit, 0, diff.stderr);
  assert.match(diff.stdout, /^Contract diff from \.omega\/contract\.json: no changes$/m);
});

test("eval --json reports every judge of every case", () => {
  const result = omega(["eval", "--spec", "omega.agent.json", "--suite", "omega.eval.json", "--json"], { cwd: copyAgent() });
  assert.equal(result.exit, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.passed, true);
  assert.equal(report.passedCases, 2);
  assert.deepEqual(report.cases.map((item) => item.id), ["keeps-every-change", "keeps-a-single-change"]);
  // Suite-level judges apply to every case; each case adds its own.
  for (const item of report.cases) {
    assert.deepEqual(item.judges.map((judge) => [judge.kind, judge.passed]), [["trace.excludes", true], ["trace.max_turns", true], ["output.contains", true]]);
  }
  assert.equal(report.cases[0].output, "Echo: Merged: add CSV export; fix login timeout");
  assert.equal(report.cases[0].judges[1].reason, "Trace used 1/1 allowed model turn(s).");
});

test("the gate goes red on an invalid spec, a failing judge, a spec with no sandbox and a remote sandbox", () => {
  // An invalid spec: validate exits 1 and names the field.
  const invalid = copyAgent();
  const spec = readJson(join(invalid, "omega.agent.json"));
  writeJson(join(invalid, "omega.agent.json"), { ...spec, instructions: "" });
  const invalidGate = runGate({ dir: invalid, steps: gateSteps().slice(0, 1) });
  assert.equal(invalidGate.ok, false);
  assert.equal(stepOf(invalidGate, "validate").exit, 1);
  assert.equal(stepOf(invalidGate, "validate").stdout, "AgentSpec invalid: omega.agent.json\n- $.instructions: must be a non-empty string.\n");

  // A judge the output does not satisfy: eval exits 1 and names the failed judge.
  const failing = copyAgent();
  const suite = readJson(join(failing, "omega.eval.json"));
  suite.cases[0].judges = [{ kind: "output.contains", params: { text: "Release notes:" } }];
  writeJson(join(failing, "omega.eval.json"), suite);
  const failingGate = runGate({ dir: failing, steps: gateSteps() });
  assert.equal(failingGate.ok, false);
  assert.deepEqual(failingGate.results.map((result) => [result.step, result.ok]), [["validate", true], ["run", true], ["eval", false], ["contract", true]]);
  assert.match(stepOf(failingGate, "eval").stdout, /^Result: failed \(1\/2 cases, score 0\.833\)$/m);
  assert.match(stepOf(failingGate, "eval").stdout, /^- keeps-every-change: failed score=0\.667 .*; failed: output\.contains$/m);

  // No sandbox declared: the spec still runs, but the release policy refuses it.
  const unsandboxed = copyAgent();
  const { sandbox, ...withoutSandbox } = readJson(join(unsandboxed, "omega.agent.json"));
  assert.equal(sandbox.mode, "local");
  writeJson(join(unsandboxed, "omega.agent.json"), withoutSandbox);
  const unsandboxedGate = runGate({ dir: unsandboxed, steps: gateSteps() });
  assert.deepEqual(unsandboxedGate.results.map((result) => [result.step, result.exit]), [["validate", 0], ["run", 0], ["eval", 0], ["contract", 1]]);
  const refused = stepOf(unsandboxedGate, "contract").stdout;
  assert.match(refused, /^Omega contract policy: failed$/m);
  assert.match(refused, /^- ERROR policy\.sandbox_mode_denied \$\.sandbox\.mode: Sandbox mode 'unspecified' is not allowed by policy 'Release Contract Policy'\.$/m);

  // Remote policies omit root and inheritEnv, even inheritEnv:false. Without a provider, every step refuses them.
  const unnamed = copyAgent();
  writeJson(join(unnamed, "omega.agent.json"), { ...spec, sandbox: { mode: "remote", network: "none" } });
  const unnamedGate = runGate({ dir: unnamed, steps: gateSteps() });
  assert.deepEqual(unnamedGate.results.map((result) => [result.step, result.exit]), [["validate", 1], ["run", 1], ["eval", 1], ["contract", 1]]);
  assert.match(stepOf(unnamedGate, "validate").stdout, /^- \$\.sandbox\.provider: sandbox mode 'remote' needs provider: one of e2b, daytona\.$/m);
  for (const step of ["run", "eval", "contract"]) {
    assert.match(stepOf(unnamedGate, step).stdout + stepOf(unnamedGate, step).stderr, /sandbox mode 'remote' needs provider/);
  }

  // With a provider the spec validates, runs and passes its eval (no tool runs, so no hosted machine is
  // created and no key is needed), and the release policy refuses the remote sandbox.
  const remote = copyAgent();
  writeJson(join(remote, "omega.agent.json"), { ...spec, sandbox: { mode: "remote", provider: "e2b", network: "none" } });
  const remoteGate = runGate({ dir: remote, steps: gateSteps() });
  assert.deepEqual(remoteGate.results.map((result) => [result.step, result.exit]), [["validate", 0], ["run", 0], ["eval", 0], ["contract", 1]]);
  assert.match(stepOf(remoteGate, "contract").stdout, /^- ERROR policy\.sandbox_mode_denied \$\.sandbox\.mode: Sandbox mode 'remote' is not allowed by policy 'Release Contract Policy'\.$/m);
});

test("omega init scaffolds 28 files whose own gate passes, except the release policy", () => {
  const scaffold = scaffoldProject();
  assert.equal(scaffold.init.exit, 0, scaffold.init.stderr);
  assert.match(scaffold.init.stdout.split("\n")[0], /^Created support-desk in .+ \(28 files, echo model\)\.$/);
  assert.equal(scaffold.files.length, 28);
  for (const file of ["omega.agent.json", "omega.eval.json", "omega.capabilities.json", "omega.workflow.json", "tools.ts", "quickstart.ts"]) {
    assert.ok(scaffold.files.includes(file), `scaffold has ${file}`);
  }

  // The capabilities file declares the spec's tools as stubs, which is why the bare CLI can run the spec.
  const spec = readJson(join(scaffold.dir, "omega.agent.json"));
  const capabilities = readJson(join(scaffold.dir, "omega.capabilities.json"));
  assert.deepEqual(capabilities.tools.map((declared) => declared.name).sort(), [...spec.tools].sort());
  assert.match(capabilities.metadata.note, /The tools are STUBS/);

  const gate = runGate({ dir: scaffold.dir, steps: SCAFFOLD_STEPS });
  assert.equal(gate.ok, true);
  assert.equal(stepOf(gate, "run").stdout, "Echo: Where is my order?\n");
  assert.match(stepOf(gate, "eval").stdout, /^Result: passed \(6\/6 cases, score 1\.000\)$/m);
  const refused = stepOf(gate, "contract").stdout;
  assert.match(refused, /^Agent contract readiness: blocked \(not releasable\)$/m);
  // Refused twice over: every tool is an omega.capabilities.json stub, and the handoff has no agent.
  for (const [index, name] of spec.tools.entries()) {
    assert.match(refused, new RegExp(`^- ERROR policy\\.tool_preview_stub \\$\\.tools\\[${index}\\]: Tool '${name}' is a preview stub and must be replaced by a real registered tool before this policy passes\\.$`, "m"));
  }
  assert.match(refused, /^- ERROR policy\.handoff_unresolved \$\.handoffs\[0\]: Handoff 'human-reviewer' must be resolved before this policy passes\.$/m);
});

test("with the handoff removed, the release policy still refuses the scaffold's stub tools; the development policy passes them", () => {
  const scaffold = scaffoldProject({ name: "stub-check" });
  const specFile = join(scaffold.dir, "omega.agent.json");
  const { handoffs, handoffPolicies, ...spec } = readJson(specFile);
  assert.deepEqual(handoffs, ["human-reviewer"]);
  writeJson(specFile, spec);
  const result = omega(["contract", "--spec", "omega.agent.json", "--policy", "release"], { cwd: scaffold.dir });
  assert.equal(result.exit, 1);
  assert.match(result.stdout, /^Omega contract policy: failed$/m);
  // The stubs are registered, so the contract resolves them; the policy is what refuses them.
  assert.match(result.stdout, /^Tools: search_docs:resolved, lookup_account:resolved, create_ticket:resolved, approval_request:resolved$/m);
  const errors = result.stdout.split("\n").filter((line) => line.startsWith("- ERROR policy."));
  assert.deepEqual(errors.map((line) => line.split(" ").slice(2, 4).join(" ")), [
    "policy.tool_preview_stub $.tools[0]:",
    "policy.tool_preview_stub $.tools[1]:",
    "policy.tool_preview_stub $.tools[2]:",
    "policy.tool_preview_stub $.tools[3]:"
  ]);

  // The development policy has no resolved-tools rule, so the stubs still pass there, and `omega run` still runs.
  const development = omega(["contract", "--spec", "omega.agent.json", "--policy", "development"], { cwd: scaffold.dir });
  assert.equal(development.exit, 0, development.stderr);
  assert.match(development.stdout, /^Omega contract policy: passed$/m);
  const run = omega(["run", "--spec", "omega.agent.json", "--input", "hi"], { cwd: scaffold.dir });
  assert.equal(run.exit, 0, run.stderr);
  assert.equal(run.stdout, "Echo: hi\n");
});

test("a suite case with no judges passes, and an unknown judge kind fails the whole eval", () => {
  const dir = copyAgent();
  // `expectContains` is not a judge, so this case checks nothing and passes.
  writeJson(join(dir, "typo.eval.json"), { id: "typo", cases: [{ id: "unchecked", input: "x", expectContains: "never checked" }] });
  const typo = omega(["eval", "--spec", "omega.agent.json", "--suite", "typo.eval.json"], { cwd: dir });
  assert.equal(typo.exit, 0);
  assert.match(typo.stdout, /^Result: passed \(1\/1 cases, score 1\.000\)$/m);

  writeJson(join(dir, "unknown.eval.json"), { id: "unknown", judges: [{ kind: "output.includes", params: { text: "x" } }], cases: [{ id: "c", input: "x" }] });
  const unknown = omega(["eval", "--spec", "omega.agent.json", "--suite", "unknown.eval.json"], { cwd: dir });
  assert.equal(unknown.exit, 1);
  assert.match(unknown.stderr, /\$\.judges\[0\]\.kind is not a supported eval judge\./);
});

test("the run step uses echo unless --backend is given, --backend replaces the spec's model, and vertex fails closed without a key", () => {
  const dir = copyAgent();
  // A spec naming any other model is blocked: without --backend the CLI registers only echo.
  const spec = readJson(join(dir, "omega.agent.json"));
  writeJson(join(dir, "vertex.agent.json"), { ...spec, model: "vertex:gemini-3.5-flash" });
  const blocked = omega(["run", "--spec", "vertex.agent.json", "--input", "hi"], { cwd: dir });
  assert.equal(blocked.exit, 1);
  assert.equal(blocked.stderr, "omega run: no provider for model vertex:gemini-3.5-flash; pass --backend vertex --model gemini-3.5-flash, or set the spec's model to echo for a local check.\n");
  const echoed = omega(["run", "--spec", "vertex.agent.json", "--input", "hi", "--backend", "echo"], { cwd: dir });
  assert.equal(echoed.exit, 0, echoed.stderr);
  assert.equal(echoed.stdout, "Echo: hi\n");

  const echo = omega(["run", "--spec", "omega.agent.json", "--input", "hi", "--backend", "echo"], { cwd: dir });
  assert.equal(echo.exit, 0, echo.stderr);
  assert.equal(echo.stdout, "Echo: hi\n");

  const vertex = omega(["run", "--spec", "omega.agent.json", "--input", "hi", "--backend", "vertex"], { cwd: dir });
  assert.equal(vertex.exit, 1);
  assert.equal(vertex.stdout, "");
  assert.match(vertex.stderr, /^Provider unavailable: No Vertex service-account credential found\. Set one of OMEGA_VERTEX_CREDS, OMEGA_VERTEX_SA, GOOGLE_APPLICATION_CREDENTIALS /m);
});

test("the CLI never sees ambient Google credentials, and live mode maps OMEGA_VERTEX_* onto the ones it reads", () => {
  const saved = { ...process.env };
  try {
    process.env.GOOGLE_APPLICATION_CREDENTIALS = "/tmp/ambient-key.json";
    process.env.OMEGA_VERTEX_SA = "/tmp/ambient-sa.json";
    const env = cliEnv();
    assert.equal(env.GOOGLE_APPLICATION_CREDENTIALS, undefined);
    assert.equal(env.OMEGA_VERTEX_SA, undefined);
    assert.equal(env.OMEGA_NO_UPDATE_CHECK, "1");

    delete process.env.OMEGA_LIVE_MODEL;
    delete process.env.OMEGA_VERTEX_CREDS;
    assert.throws(() => gateSteps({ live: true }), /live step runs on Vertex AI unless OMEGA_LIVE_MODEL names a model: set OMEGA_VERTEX_CREDS/);

    Object.assign(process.env, { OMEGA_VERTEX_CREDS: "/keys/sa.json", OMEGA_VERTEX_PROJECT: "my-project", OMEGA_VERTEX_MODEL: "gemini-3.5-flash" });
    const run = gateSteps({ live: true }).find((step) => step.step === "run");
    assert.deepEqual(run.args.slice(-4), ["--backend", "vertex", "--model", "gemini-3.5-flash"]);
    assert.deepEqual(run.env, { GOOGLE_APPLICATION_CREDENTIALS: "/keys/sa.json", GOOGLE_CLOUD_LOCATION: "global", GOOGLE_CLOUD_PROJECT: "my-project" });
    assert.equal(cliEnv(run.env).GOOGLE_APPLICATION_CREDENTIALS, "/keys/sa.json");
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
});

test("live mode runs the step on the model OMEGA_LIVE_MODEL names, with no Vertex key", () => {
  const saved = process.env.OMEGA_LIVE_MODEL;
  try {
    delete process.env.OMEGA_VERTEX_CREDS;
    for (const [spec, args] of [
      ["openai:gpt-4o-mini", ["--backend", "openai", "--model", "openai/gpt-4o-mini"]],
      ["anthropic:claude-haiku-4-5", ["--backend", "anthropic", "--model", "anthropic/claude-haiku-4-5"]],
      ["openrouter:qwen/qwen3-coder", ["--backend", "openrouter", "--model", "qwen/qwen3-coder"]]
    ]) {
      process.env.OMEGA_LIVE_MODEL = spec;
      const run = gateSteps({ live: true }).find((step) => step.step === "run");
      assert.deepEqual(run.args.slice(-4), args);
      assert.deepEqual(run.env, {});
    }
    process.env.OMEGA_LIVE_MODEL = "vertex:gemini-3.5-flash";
    assert.throws(() => gateSteps({ live: true }), /set OMEGA_VERTEX_CREDS/);
  } finally {
    if (saved === undefined) delete process.env.OMEGA_LIVE_MODEL;
    else process.env.OMEGA_LIVE_MODEL = saved;
  }
});

test("node examples/cookbook/03-cli-spec-agent/index.mjs prints both gates and exits 0", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^gate: agent\/omega\.agent\.json on echo$/m);
  assert.match(run.stdout, /^ {2}PASS {2}eval {6}exit 0 \(want 0\) {2}Result: passed \(2\/2 cases, score 1\.000\)$/m);
  assert.match(run.stdout, /^omega init support-desk: exit 0, 28 files$/m);
  assert.match(run.stdout, /^ {2}PASS {2}contract {2}exit 1 \(want 1\) {2}- ERROR policy\.tool_preview_stub \$\.tools\[0\]: Tool 'search_docs' is a preview stub /m);
  assert.match(run.stdout, /^gate passed: every command exited with the expected code$/m);
});

/** The body of the first fence after the line that starts with `lead` in this recipe's README. */
function readmeFence(lead) {
  const lines = readFileSync(new URL("./README.md", import.meta.url), "utf8").split("\n");
  const at = lines.findIndex((line) => line.startsWith(lead));
  assert.notEqual(at, -1, `README has a line starting ${JSON.stringify(lead)}`);
  const open = lines.findIndex((line, index) => index > at && line.startsWith("```"));
  const close = lines.findIndex((line, index) => index > open && line === "```");
  return lines.slice(open + 1, close).join("\n");
}

test("the README's by-hand gate runs as written: the setup block, then the four commands, from the repository root", () => {
  const setup = readmeFence("To run the gate by hand");
  const gate = readmeFence("Then the gate's four commands");
  assert.match(setup, /^omega\(\) \{ node "\$omega_checkout\/packages\/cli\/dist\/index\.js" "\$@"; \}$/m);
  assert.equal(gate.split("\n").filter((line) => line.startsWith("omega ")).length, 4);
  const script = `set -e\n${setup}\n${gate}\necho "contract written: $(test -f .omega/contract.json && echo yes)"\necho "in a copy: $(test "$PWD" != "$omega_checkout" && echo yes)"\n`;
  const repo = fileURLToPath(new URL("../../../", import.meta.url));
  const run = spawnSync("bash", ["-c", script], { cwd: repo, env: cliEnv(), encoding: "utf8", timeout: 120_000 });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /^AgentSpec valid: omega\.agent\.json$/m);
  assert.match(run.stdout, new RegExp(`^Echo: ${SAMPLE_INPUT}$`, "m"));
  assert.match(run.stdout, /^Result: passed \(2\/2 cases, score 1\.000\)$/m);
  assert.match(run.stdout, /^Omega contract policy: warned$/m);
  assert.match(run.stdout, /^contract written: yes$/m);
  assert.match(run.stdout, /^in a copy: yes$/m);
});
