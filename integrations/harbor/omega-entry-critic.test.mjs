import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const repo = (path) => JSON.stringify(new URL(`../../${path}`, import.meta.url).href);
const core = repo("packages/core/dist/index.js");
const testing = repo("packages/core/dist/testing.js");
const harness = repo("packages/agent-harness/dist/index.js");
const VALUE_FREE = /fixture-|harness:|\(integrate\)|part-\d|notes\/|[0-9a-f]{40}/;
const ON = ["--critic", "on", "--deadline-sec", "900"];

// Instrument all three deploy-time imports. A refusal or an off run must not depend on the critic module.
function deploy(t, mode) {
  const root = mkdtempSync(join(tmpdir(), "omega-entry-critic-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const work = join(root, "work");
  const imports = join(root, "imports");
  const calls = join(root, "calls");
  const providers = join(root, "providers");
  const result = join(root, "result.json");
  const pkg = join(root, "node_modules/@omega/core");
  mkdirSync(pkg, { recursive: true });
  mkdirSync(join(root, "dist"));
  mkdirSync(work);
  writeFileSync(join(root, "package.json"), '{"type":"module"}');
  writeFileSync(join(pkg, "package.json"), '{"type":"module","exports":"./index.js"}');
  writeFileSync(join(root, "goal"), "Answer with the color blue. fixture-goal\n");
  copyFileSync(new URL("./omega-entry.mjs", import.meta.url), join(root, "entry.mjs"));
  const mark = (word) => `import { appendFileSync } from 'node:fs'; appendFileSync(process.env.IMPORTS, '${word}\\n');\n`;
  const guard = `throw new Error('unexpected import');`;
  const offDist = `export const resolveProfile = () => ({ id: 'lean', society: false });
    export const createHarnessAgent = () => ({ runTask: async () => ({ status: 'completed', turns: 1, toolCalls: 0, toolFailures: 0 }) });`;
  const offCore = `export class ChatCompletionsCompatibleProvider {};
    export const withVendorToolChoiceNoneRecovery = (_, p) => p;
    export const modelRetryEnabled = () => false; export const modelContextWindow = () => ({ tokens: 180000, source: "default" }); export const redactSecretsInText = s => s;`;
  // Real built harness and actual critic wrapper. The sole substitution is the vendor transport.
  const scriptedCore = `export * from ${core}; import { functionModel } from ${testing};
    import { writeFileSync } from 'node:fs';
    let next = 0;
    export class ChatCompletionsCompatibleProvider {
      constructor(options) {
        const instance = ++next;
        const { model: built, replayReasoningContent: replay, limits } = options;
        appendFileSync(process.env.PROVIDERS, JSON.stringify({ model: built, replay, window: limits?.contextTokens?.value }) + '\\n');
        return functionModel({ id: options.id, billing: 'paid', honorsMaxOutputTokens: true,
          hardBudget: { estimateInputTokens: () => 11 }, respond: () => {
          const { model, reasoningEffort: effort } = options;
          appendFileSync(process.env.CALLS, JSON.stringify({ model, effort, instance }) + '\\n');
          const critic = effort !== 'high';
          if (!critic) writeFileSync(process.env.WORK + '/fixture-note', 'fixture-diff\\n');
          return { content: critic ? JSON.stringify({ verdict: 'PASS', failures: [] }) : 'Blue. fixture-answer',
            usage: { inputTokens: critic ? 11 : 3, outputTokens: 2, costUsd: 0.001 } };
        }});
      }
    }`;
  writeFileSync(join(root, "dist/index.js"), mark("harness") + (mode === "real" ? `export * from ${harness};` : mode === "off" ? offDist : guard));
  writeFileSync(join(pkg, "index.js"), mark("core") + (mode === "real" ? scriptedCore : mode === "off" ? offCore : guard));
  const critic = new URL("./omega-critic.mjs", import.meta.url);
  if (mode === "real" && existsSync(critic)) copyFileSync(critic, join(root, "omega-critic.mjs"));
  else writeFileSync(join(root, "omega-critic.mjs"), mark("critic") + guard);
  return (args, env = {}) => {
    for (const path of [calls, providers, imports, result]) rmSync(path, { force: true });
    const child = spawnSync(process.execPath, [join(root, "entry.mjs"), "--workdir", work, "--instruction-file", join(root, "goal"),
      "--result", result, "--model", "openai/gpt-4.1", ...args], { cwd: work, encoding: "utf8", timeout: 45_000,
      env: { PATH: process.env.PATH, HOME: root, WORK: work, IMPORTS: imports, CALLS: calls, PROVIDERS: providers,
        OPENAI_API_KEY: "unit-fixture", OPENAI_BASE_URL: "https://provider.invalid/v1", OMEGA_TRACE_EXPORT_MODE: "off", ...env } });
    assert.equal(child.error, undefined);
    assert.ok(existsSync(result), `missing entry result; exit ${child.status}: ${child.stderr}`);
    return { code: child.status, stderr: child.stderr, result: JSON.parse(readFileSync(result, "utf8")),
      imports: existsSync(imports) ? readFileSync(imports, "utf8").trim().split("\n") : [],
      calls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").map(row => JSON.parse(row)) : [],
      providers: existsSync(providers) ? readFileSync(providers, "utf8").trim().split("\n").map(row => JSON.parse(row)) : [] };
  };
}

for (const [description, args] of [
  ["invalid switch", ["--critic", "yes", "--deadline-sec", "900"]],
  ["missing deadline", ["--critic", "on"]],
  ["invalid effort", [...ON, "--critic-effort", "extra"]],
  ["invalid model", [...ON, "--critic-model", "example"]],
  ["different vendor", [...ON, "--critic-model", "anthropic/example"]],
  ["zero budget", [...ON, "--critic-budget-sec", "0"]],
  ["fractional budget", [...ON, "--critic-budget-sec", "1.5"]],
  ["zero token cap", [...ON, "--critic-max-tokens", "0"]],
  ["unsafe token cap", [...ON, "--critic-max-tokens", String(Number.MAX_SAFE_INTEGER + 1)]],
  ["team arm T", [...ON, "--arm", "T", "--profile", "society", "--society-integrator", "rewrite"]],
  ["team arm T-int", [...ON, "--arm", "T-int", "--profile", "society", "--society-integrator", "verifier-only"]],
  ["society profile", [...ON, "--profile", "society"]],
  ["ablated society profile", [...ON, "--profile", "society~no-adversarialVerify"]],
]) {
  test(`critic refuses ${description} before importing a runtime or contacting a provider`, t => {
    const run = deploy(t, "guard")(args);
    assert.equal(run.code, 2, run.stderr);
    assert.deepEqual(run.result, { status: "failed", errorClass: "usage_error" });
    assert.deepEqual(run.imports, []);
  });
}

test("critic off matches omission without loading the critic", t => {
  const run = deploy(t, "off");
  const omitted = run([]);
  assert.equal(omitted.code, 0, omitted.stderr);
  assert.equal(omitted.result.status, "completed");
  assert.deepEqual(run(["--critic", "off"]), omitted);
});

for (const [description, args, profile, model, effort] of [
  ["defaults to the agent model at low effort", [], "lean", "gpt-4.1", "low"],
  ["uses a same-vendor override with the skeptic ablated", ["--critic-model", "openai/gpt-4.1-mini", "--critic-effort", "medium"], "full~no-adversarialVerify", "gpt-4.1-mini", "medium"],
]) {
  test(`real entry critic ${description}; separate meter and value-free review`, t => {
    const run = deploy(t, "real")([...ON, "--arm", "S1", "--profile", profile, "--effort", "high", ...args]);
    assert.equal(run.code, 0, JSON.stringify(run.result) + run.stderr);
    assert.equal(run.result.status, "completed");
    const { criticReview, runReceipt } = run.result;
    assert.equal(criticReview?.verdict, "pass");
    assert.equal(criticReview.revision, "none");
    assert.doesNotMatch(JSON.stringify(criticReview), VALUE_FREE);
    const agents = run.calls.filter(c => c.model === "gpt-4.1" && c.effort === "high");
    const critics = run.calls.filter(c => c.model === model && c.effort === effort);
    assert.ok(agents.length && critics.length, JSON.stringify(run.calls));
    assert.ok(critics.every(c => agents.every(a => a.instance !== c.instance)));
    assert.equal(runReceipt.critic, "on");
    assert.equal(runReceipt.meteredTokens.input, 3 * agents.length);
    assert.equal(runReceipt.criticMeteredTokens.input, 11 * critics.length);
    assert.equal(runReceipt.meteredTokens.replies, agents.length);
    assert.equal(runReceipt.criticMeteredTokens.replies, critics.length);
  });
}

// Route settings are per model: a separate critic model gets its own, read before MCP or any model call.
for (const [description, agentModel, criticModel, agentRoute, criticRoute] of [
  ["a listed critic model beside an unlisted agent model", undefined, "openai/deepseek/deepseek-v4.1-flash", false, true],
  ["an unlisted critic model beside a listed agent model", "openai/z-ai/glm-5.3-flash", "openai/gpt-4.1-mini", true, false],
  ["the default critic of a listed agent model", "openai/deepseek/deepseek-v4.1-flash", undefined, true, true],
]) {
  test(`real entry builds route settings per model for ${description}`, t => {
    const run = deploy(t, "real")([...ON, "--profile", "lean", ...(agentModel ? ["--model", agentModel] : []),
      ...(criticModel ? ["--critic-model", criticModel] : [])]);
    assert.equal(run.code, 0, JSON.stringify(run.result) + run.stderr);
    const routed = { replay: true, window: 1_048_576 }, unrouted = { replay: undefined, window: undefined };
    const [agent, critic] = run.providers;
    assert.equal(run.providers.length, 2, JSON.stringify(run.providers));
    assert.deepEqual({ replay: agent.replay, window: agent.window }, agentRoute ? routed : unrouted);
    assert.deepEqual({ replay: critic.replay, window: critic.window }, criticRoute ? routed : unrouted);
  });
}

test("a bad route switch for a listed critic model fails the run before any provider is built", t => {
  const run = deploy(t, "real")([...ON, "--critic-model", "openai/z-ai/glm-5.3-flash"], { OMEGA_HARBOR_WINDOW: "OFF" });
  assert.equal(run.code, 2);
  assert.deepEqual(run.result, { status: "failed",
    errorMessage: "Harbor window expects on, off or a positive safe integer.",
    errorClass: "invalid_harbor_window" });
  assert.deepEqual(run.providers, []);
  assert.deepEqual(run.calls, []);
});
