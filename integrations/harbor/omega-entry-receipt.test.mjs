import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// The entry's `--arm` option: the guard that refuses arms that must not run, and the value-free run receipt (`runReceipt`)
// a run with `--arm` adds to its result. Stub deploy folders record what the entry imports and what it is given, so the
// guard is checked with no import of the harness and no model call; one team folder runs the real built harness on a
// scripted model. Every name below is made up.

const repoFile = (path) => pathToFileURL(fileURLToPath(new URL(`../../${path}`, import.meta.url))).href;
const USAGE_ERROR = { status: "failed", errorClass: "usage_error" };
const VALUE_FREE = /fixture-|harness:|\(integrate\)|part-\d|notes\/|[0-9a-f]{40}/;
const ATTEMPTS_HINT = "use attempts separately from registered arms, with a valid count and budgets";
const PARTS = [
  { goal: "Write notes/alpha.txt with the alpha notes" },
  { goal: "Write notes/beta.txt with the beta notes" },
  { goal: "Write notes/gamma.txt with the gamma notes" }
];

function folder(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function deployFolder(t, distBody, coreBody, mockRedact = false) {
  const dir = folder(t, "omega-harbor-receipt-");
  const entry = join(dir, "omega-entry.mjs");
  copyFileSync(new URL("./omega-entry.mjs", import.meta.url), entry);
  mkdirSync(join(dir, "dist"));
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  writeFileSync(join(dir, "dist/index.js"), distBody);
  const core = join(dir, "node_modules/@omega/core");
  mkdirSync(core, { recursive: true });
  writeFileSync(join(core, "package.json"), '{"type":"module","exports":"./index.js"}');
  writeFileSync(join(core, "index.js"), `
    import { appendFileSync } from "node:fs";
    if (process.env.TEST_IMPORT_MARK) appendFileSync(process.env.TEST_IMPORT_MARK, "core\\n");
    export const createRetryingModelProvider = (provider) => provider;
    export const modelRetryEnabled = () => true;
    export const withVendorToolChoiceNoneRecovery = (_vendor, provider) => provider;
    export const withRefusedRetry = (options) => options;
    export async function connectOmegaMcpServers() { throw new Error("no MCP in these tests"); }
    ${mockRedact ? `export const redactSecretsInText = (text) => text; export { modelContextWindow } from ${JSON.stringify(repoFile("packages/core/dist/index.js"))};` :
      `export { modelContextWindow, redactSecretsInText } from ${JSON.stringify(repoFile("packages/core/dist/index.js"))};`}
    ${coreBody}
  `);
  const instruction = join(dir, "instruction.txt");
  writeFileSync(instruction, "Write the three notes.\n", "utf8");
  return { dir, entry, instruction, result: join(dir, "result.json"), capture: join(dir, "capture.json"), mark: join(dir, "imports.txt") };
}

function runEntry(deploy, { args, env = {}, cwd = deploy.dir, workdir = deploy.dir, timeout = 20_000 }) {
  rmSync(deploy.capture, { force: true });
  rmSync(deploy.mark, { force: true });
  const child = spawnSync(process.execPath, [deploy.entry, "--instruction-file", deploy.instruction, "--workdir", workdir,
    "--result", deploy.result, ...args], {
    cwd, encoding: "utf8", timeout,
    env: { PATH: process.env.PATH, TEST_CAPTURE: deploy.capture, TEST_IMPORT_MARK: deploy.mark, OPENAI_API_KEY: "unit-fixture",
      OPENAI_BASE_URL: "https://provider.invalid/v1", ANTHROPIC_API_KEY: "unit-fixture",
      ANTHROPIC_BASE_URL: "https://provider.invalid", OMEGA_TRACE_EXPORT_MODE: "off", ...env }
  });
  assert.equal(child.error, undefined);
  const resultText = readFileSync(deploy.result, "utf8");
  return { code: child.status, result: JSON.parse(resultText), resultText, stderr: child.stderr,
    ran: existsSync(deploy.capture), imported: existsSync(deploy.mark) ? readFileSync(deploy.mark, "utf8").trim().split("\n") : [],
    capture: () => JSON.parse(readFileSync(deploy.capture, "utf8")) };
}

// The provider the stub core builds replays TEST_REPLIES, one per call in order: { raw, usage } as the vendor reply.
const STUB_CORE = (withKeep) => `
  const replies = () => JSON.parse(process.env.TEST_REPLIES ?? "[]");
  let next = 0;
  const reply = () => { const r = replies()[next++] ?? {}; return { content: "ok", ...(r.noUsage ? {} : { usage: r.usage ?? {} }), ...(r.noRaw ? {} : { raw: r.raw }) }; };
  class Provider {
    constructor(options) { this.options = options; this.id = options.id; }
    get limits() { return this.options.limits; }
    async generate() { return reply(); }
    async *stream() { yield { kind: "model.stream.delta" }; yield { kind: "model.stream.completed", response: reply() }; }
  }
  export class ChatCompletionsCompatibleProvider extends Provider {}
  export class AnthropicMessagesProvider extends Provider {}
  ${withKeep ? "export const keepInternalCallsOnGenerate = (_original, layered) => layered;" : ""}
`;

const STUB_DIST = `
  import { appendFileSync, writeFileSync } from "node:fs";
  if (process.env.TEST_IMPORT_MARK) appendFileSync(process.env.TEST_IMPORT_MARK, "dist\\n");
  export function societySeatRoster(n) {
    return Array.from({ length: n }, (_, index) => ({ id: "harness:member-" + String(index + 1).padStart(2, "0") }));
  }
  const SOCIETIES = { full: false, society: { maxConcurrentSubtasks: 3 } };
  export function resolveProfile(id) {
    if (!Object.hasOwn(SOCIETIES, id)) throw new Error("private profile details");
    return { id, maxTurns: 24, society: SOCIETIES[id] };
  }
  export function createHarnessAgent(options) {
    return { async runTask(task) {
      writeFileSync(process.env.TEST_CAPTURE, JSON.stringify({ options: { ...options, provider: undefined }, task }));
      for (const step of JSON.parse(process.env.TEST_DRIVE ?? "[]")) {
        if (step === "generate") await options.provider.generate({ messages: [] });
        else for await (const _event of options.provider.stream({ messages: [] })) { /* drained */ }
      }
      if (process.env.TEST_THROW) throw new Error("fixture-private-failure");
      if (process.env.TEST_RESULT) return JSON.parse(process.env.TEST_RESULT);
      return { status: "completed", turns: 2, toolCalls: 1, toolFailures: 0, startedAtMs: 100, endedAtMs: 200 };
    }};
  }
`;

function stub(t, { withKeep = true } = {}) {
  const deploy = deployFolder(t, STUB_DIST, STUB_CORE(withKeep));
  return { ...deploy, run({ model = "openai/example/model", extra = [], env = {} } = {}) {
    return runEntry(deploy, { args: ["--model", model, ...extra], env });
  } };
}

function assertRefusal(run, line, { noImports = false } = {}) {
  assert.equal(run.code, 2, run.stderr);
  assert.deepEqual(run.result, USAGE_ERROR);
  assert.equal(run.ran, false);
  assert.equal(run.stderr, `omega: ${line}\n`);
  if (noImports) assert.deepEqual(run.imported, []);
}

// ---- G8: the entry guard ------------------------------------------------------------------------------------------

test("incomplete attempt flags are refused before imports", (t) => {
  const f = stub(t);
  for (const words of [["--attempts", "2"], ["--attempts=2"], ["--attempts-budget-usd", "1"], ["--attempts-budget-usd=1"], ["--attempts"]]) {
    assertRefusal(f.run({ extra: ["--profile", "full", ...words] }), `--attempts is refused: ${ATTEMPTS_HINT}`, { noImports: true });
  }
  // Before the other checks: a team flag and a bad deadline do not change the line.
  assertRefusal(f.run({ extra: ["--profile", "society", "--society-integrator", "rewrite", "--attempts", "2"] }), `--attempts is refused: ${ATTEMPTS_HINT}`, { noImports: true });
});

test("attempt usage guards handle equals syntax and the option terminator", (t) => {
  const f = stub(t);
  assertRefusal(f.run({ extra: ["--attempts=3", "--profile", "full"] }), `--attempts is refused: ${ATTEMPTS_HINT}`, { noImports: true });
  const after = f.run({ extra: ["--profile", "full", "--", "--attempts"] });
  assert.notEqual(after.stderr, `omega: --attempts is refused: ${ATTEMPTS_HINT}\n`);
});

test("attempt modes dispatch to the measured factory and publish only metrics", (t) => {
  const dist = STUB_DIST + `
    import assert from "node:assert/strict";
    export async function runAttempts(makeAgent, task, { onEvent, ...options }) {
      const [k, shared, budgetMs] = JSON.parse(process.env.TEST_ATTEMPTS);
      assert.equal(typeof onEvent, "function");
      assert.deepEqual(options, { attempts: k, budgetUsd: 2, budgetMs, hardStopCeilingMs: 60000,
        ...(shared ? { swarm: true } : {}) });
      assert.deepEqual(task.deadline, { inMs: 60000 });
      let wrapped = 0;
      for (let i = 0; i < k; i++) {
        const agent = makeAgent({ index: i, traceSinks: [i], wrapProvider: p => { wrapped++; return p; },
          ...(shared ? { swarm: { tools: [i] } } : {}) });
        await agent.runTask(task);
      }
      assert.equal(wrapped, k);
      const row = { ms: 2, costUsd: 0.5, posts: 1, status: "passed-critic", privateText: "fixture-hidden" };
      return { result: { status: "completed" }, attempts: { attemptsRun: k, perAttempt: [row],
        ...(shared ? { swarm: { mode: "swarm", promotedIndex: 0, promotedAtMs: 2, stoppedByPromotion: k - 1,
          criticChecksRun: 1, boardTotals: { environment_fact: 1, privateText: "fixture-hidden" },
          perAttempt: [row, { ...row, status: "changed-after-critic" }, { ...row, status: "made-up" }], privateText: "fixture-hidden" } } : {}) } };
    }
  `;
  const f = deployFolder(t, dist, STUB_CORE(true), true);
  const args = ["--model", "openai/example"];
  const single = runEntry(f, { args: [...args, "--attempts", "1"] });
  assert.equal(single.code, 0, single.stderr);
  assert.equal(single.result.attempts, undefined);
  for (const [flags, k, shared] of [[["--attempts", "2"], 2, false], [["--swarm"], 4, true],
    [["--swarm", "--attempts=3"], 3, true]]) {
    const limit = k === 4 ? [] : ["--attempts-budget-sec", "3"];
    const run = runEntry(f, { args: [...args, ...flags, "--attempts-budget-usd", "2", ...limit,
      "--deadline-sec", "120"], env: { TEST_ATTEMPTS: JSON.stringify([k, shared, k === 4 ? 60000 : 3000]) } });
    assert.equal(run.code, 0, run.stderr);
    assert.equal(run.result.attempts.attemptsRun, k);
    assert.deepEqual(run.capture().options.traceSinks, [k - 1]);
    assert.deepEqual(run.capture().options.extraTools, shared ? [k - 1] : undefined);
    assert.doesNotMatch(run.resultText, /fixture-hidden|privateText/);
    if (shared) {
      assert.equal(run.result.attempts.swarm.promotedIndex, 0);
      assert.deepEqual(run.result.attempts.swarm.perAttempt.map((r) => r.status), ["passed-critic", "changed-after-critic", "failed"]);
      for (const key of ["criticMode", "criticTurns", "criticTokens", "criticMs"]) {
        assert.equal(Object.hasOwn(run.result.attempts.swarm.perAttempt[0], key), false, key);
      }
      assert.deepEqual(run.result.attempts.swarm.boardTotals, { environment_fact: 1, failed_approach: 0, partial_result: 0 });
    } else assert.equal(run.result.attempts.swarm, undefined);
  }
});

test("--swarm-critic review binds each reviewer to its isolated sandbox and attempt meter and publishes review metrics", (t) => {
  const dist = `
    import assert from "node:assert/strict";
    export const resolveProfile = id => ({ id, society: false, maxTurns: 24 });
    export const criticProfile = (profile, limits) => ({ ...profile, ...limits });
    export const societySeatRoster = () => [];
    export function createHarnessAgent(options) {
      return { runTask: async () => {
        assert.equal(options.sandboxFor(), sandbox);
        assert.deepEqual(options.traceSinks, [sandbox]);
        assert.equal(options.extraTools?.length ?? 0, 0);
        await options.provider.generate({ messages: [] });
        return { status: "completed" };
      } };
    }
    let sandbox;
    export async function runAttempts(makeAgent, task, options) {
      assert.deepEqual(options.swarm, { critic: "review" });
      const calls = [0, 0];
      const handles = calls.map((_, index) => makeAgent({ index, traceSinks: [], swarm: { tools: [index] },
        wrapProvider: provider => ({ ...provider, generate: (...args) => { calls[index]++; return provider.generate(...args); } }) }));
      for (const [index, handle] of handles.entries()) {
        sandbox = { index };
        const isolated = sandbox;
        const reviewer = await handle.createCriticAgent({ sandboxFor: () => isolated, traceSinks: [isolated], maxTurns: 2, maxTokens: 100 });
        await reviewer.runTask(task);
        assert.deepEqual(calls, index === 0 ? [1, 0] : [1, 1]);
      }
      return { result: { status: "completed" }, attempts: { attemptsRun: 2, swarm: { mode: "swarm", perAttempt: [
        { criticMode: "isolated", criticTurns: 2, criticTokens: 71, criticMs: 35, findings: "fixture-private" },
        { criticMode: "readonly-fallback", criticTurns: 1, criticTokens: 29, criticMs: 18 }
      ] } } };
    }
  `;
  const f = deployFolder(t, dist, STUB_CORE(true) + "export const modelListPrice = () => undefined;", true);
  copyFileSync(new URL("./omega-critic.mjs", import.meta.url), join(f.dir, "omega-critic.mjs"));
  const run = runEntry(f, { args: ["--model", "openai/example", "--swarm", "--swarm-critic", "review", "--attempts", "2",
    "--attempts-budget-usd", "2", "--deadline-sec", "120"] });
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(run.result.attempts.swarm.perAttempt.map(r => [r.criticMode, r.criticTurns, r.criticTokens, r.criticMs]),
    [["isolated", 2, 71, 35], ["readonly-fallback", 1, 29, 18]]);
  assert.doesNotMatch(run.resultText, /fixture-private|findings/);
});

test("runAttempts receives the exact paid route price for each listed budgeted mode", (t) => {
  const listedId = "openai:fixture-paid";
  const price = { inputPerMillionUsd: 3, outputPerMillionUsd: 11, cacheReadPerMillionUsd: 0.5 };
  const lookup = `export const modelListPrice = id => id === ${JSON.stringify(listedId)} ? ${JSON.stringify(price)} : undefined;`;
  const dist = `
    import { writeFileSync } from "node:fs";
    export const resolveProfile = id => ({ id, society: false, maxTurns: 24 });
    export const createHarnessAgent = () => ({});
    export const criticProfile = (profile, limits) => ({ ...profile, ...limits });
    export async function runAttempts(makeAgent, task, options) {
      if (options.swarm?.critic === "review") {
        const handle = makeAgent({ traceSinks: [], wrapProvider: p => p, swarm: { tools: [1] } });
        await handle.createCriticAgent({ sandboxFor: () => ({}), traceSinks: [], maxTurns: 1, maxTokens: 50 });
      }
      writeFileSync(process.env.TEST_CAPTURE, JSON.stringify(options));
      return { result: { status: "completed" } };
    }
  `;
  const fixture = (core) => deployFolder(t, dist, STUB_CORE(true) + core, true);
  const listed = fixture(lookup);
  const review = ["--swarm", "--swarm-critic", "review"];
  for (const [deployment, model, flags, expected] of [
    [listed, "fixture-paid", [...review, "--attempts", "2"], { [listedId]: price }],
    [listed, "fixture-unlisted", review, undefined],
    [fixture(""), "fixture-paid", review, undefined], // older core without the optional lookup
    [listed, "fixture-paid", ["--swarm"], { [listedId]: price }],
    [listed, "fixture-paid", ["--attempts", "2"], { [listedId]: price }],
    [listed, "fixture-paid", ["--attempts", "1"], { [listedId]: price }]
  ]) {
    const run = runEntry(deployment, { args: ["--model", `openai/${model}`, ...flags,
      "--attempts-budget-usd", "2", "--deadline-sec", "120"] });
    assert.equal(run.code, 0, run.stderr);
    assert.deepEqual(run.capture().priceTable, expected);
  }
});

// A scripted runAttempts that runs each attempt's agent, then sends the attempt events of TEST_EVENTS to the entry's handler.
const EVENTS_DIST = STUB_DIST + `
  export async function runAttempts(makeAgent, task, options) {
    for (let index = 0; index < options.attempts; index++) {
      await makeAgent({ index, traceSinks: [], wrapProvider: (provider) => provider, ...(options.swarm ? { swarm: { tools: [index] } } : {}) }).runTask(task);
    }
    for (const event of JSON.parse(process.env.TEST_EVENTS ?? "[]")) options.onEvent?.(event);
    const row = { costUsd: 0.25, ms: 2 };
    return { result: { status: "completed", turns: 2, toolCalls: 1, toolFailures: 0, startedAtMs: 100, endedAtMs: 200,
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, costUsd: 0.25 * options.attempts } },
      attempts: { attemptsRun: options.attempts, attemptsPassedOwnCheck: 1, selectedIndex: 0, selectorRanTests: true,
        selectorHiddenTestsAbsent: true, budgetStops: 0, perAttempt: Array.from({ length: options.attempts }, () => row),
        ...(process.env.TEST_PRISTINE ? { pristineChanged: JSON.parse(process.env.TEST_PRISTINE) } : {}),
        ...(process.env.TEST_SWARM ? { swarm: JSON.parse(process.env.TEST_SWARM) } : {}) } };
  }
`;
const COPY_FLAGS = ["--attempts", "2", "--attempts-budget-usd", "2", "--deadline-sec", "120"];

test("attempt events are counted into the result, and an unsettled cost is marked as a lower bound", (t) => {
  const f = deployFolder(t, EVENTS_DIST, STUB_CORE(true), true);
  const events = [{ kind: "attempts.workdir_touched", count: 3 }, { kind: "attempts.grader_path_present", count: 1 },
    { kind: "attempts.apply_skipped", count: 2 }, { kind: "attempts.cost_unsettled", count: 2 },
    { kind: "attempts.fixture_private", count: 7 }, { kind: "attempts.apply_skipped", count: -1 }, { kind: "attempts.workdir_touched", count: "x" }];
  const run = runEntry(f, { args: ["--model", "openai/example", ...COPY_FLAGS], env: { TEST_EVENTS: JSON.stringify(events) } });
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(run.result.attempts.events, { grader_path_present: 1, workdir_touched: 3, apply_skipped: 2, cost_unsettled: 2,
    critic_size_limit: 0, critic_entry_limit: 0, pristine_changed: 0 });
  assert.equal(run.result.attempts.costUnsettled, true);
  assert.equal(run.result.usage.costUsd, 0.5);
  assert.equal(run.result.usage.costUsdLowerBound, true);
  assert.doesNotMatch(run.resultText, /fixture_private/);
});

test("attempt events without an unsettled call leave the cost exact", (t) => {
  const f = deployFolder(t, EVENTS_DIST, STUB_CORE(true), true);
  const events = [{ kind: "attempts.workdir_touched", count: 1 }];
  const run = runEntry(f, { args: ["--model", "openai/example", "--swarm", "--attempts-budget-usd", "2", "--deadline-sec", "120"],
    env: { TEST_EVENTS: JSON.stringify(events) } });
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(run.result.attempts.events, { grader_path_present: 0, workdir_touched: 1, apply_skipped: 0, cost_unsettled: 0,
    critic_size_limit: 0, critic_entry_limit: 0, pristine_changed: 0 });
  assert.equal(Object.hasOwn(run.result.attempts, "costUnsettled"), false);
  assert.equal(Object.hasOwn(run.result.usage, "costUsdLowerBound"), false);
});

test("a pristine snapshot changed during the run is counted and marked on the attempts block", (t) => {
  const f = deployFolder(t, EVENTS_DIST, STUB_CORE(true), true);
  const events = [{ kind: "attempts.pristine_changed", count: 4 }];
  const run = runEntry(f, { args: ["--model", "openai/example", ...COPY_FLAGS],
    env: { TEST_EVENTS: JSON.stringify(events), TEST_PRISTINE: "true" } });
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(run.result.attempts.events, { grader_path_present: 0, workdir_touched: 0, apply_skipped: 0, cost_unsettled: 0,
    critic_size_limit: 0, critic_entry_limit: 0, pristine_changed: 4 });
  assert.equal(run.result.attempts.pristineChanged, true);
});

test("a pristineChanged value other than true is not copied into the result", (t) => {
  const f = deployFolder(t, EVENTS_DIST, STUB_CORE(true), true);
  const run = runEntry(f, { args: ["--model", "openai/example", ...COPY_FLAGS], env: { TEST_PRISTINE: JSON.stringify("yes") } });
  assert.equal(run.code, 0, run.stderr);
  assert.equal(Object.hasOwn(run.result.attempts, "pristineChanged"), false);
  assert.doesNotMatch(run.resultText, /pristineChanged/);
});

test("a critic skipped by the change-set scan limits is counted and kept on its swarm row", (t) => {
  const f = deployFolder(t, EVENTS_DIST, STUB_CORE(true), true);
  const events = [{ kind: "attempts.critic_size_limit", count: 1 }, { kind: "attempts.critic_entry_limit", count: 2 }];
  const row = (criticDisabled) => ({ costUsd: 0.25, ms: 2, posts: 0, stoppedByPromotion: false, status: "failed",
    ...(criticDisabled === undefined ? {} : { criticDisabled }) });
  const swarm = { mode: "swarm", promotedIndex: -1, promotedAtMs: null, stoppedByPromotion: 0, criticChecksRun: 0,
    boardTotals: { environment_fact: 0, failed_approach: 0, partial_result: 0 },
    perAttempt: [row("size_limit"), row("entry_limit"), row("entry_limit"), row("disk_full")] };
  const run = runEntry(f, { args: ["--model", "openai/example", "--swarm", "--attempts-budget-usd", "2", "--deadline-sec", "120"],
    env: { TEST_EVENTS: JSON.stringify(events), TEST_SWARM: JSON.stringify(swarm) } });
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(run.result.attempts.events, { grader_path_present: 0, workdir_touched: 0, apply_skipped: 0, cost_unsettled: 0,
    critic_size_limit: 1, critic_entry_limit: 2, pristine_changed: 0 });
  assert.deepEqual(run.result.attempts.swarm.perAttempt.map((r) => r.criticDisabled), ["size_limit", "entry_limit", "entry_limit", undefined]);
  assert.equal(Object.hasOwn(run.result.attempts.swarm.perAttempt[3], "criticDisabled"), false);
  assert.doesNotMatch(run.resultText, /disk_full/);
});

test("REGRESSION GUARD: a budgeted run with no attempt events writes the result it wrote before", (t) => {
  const f = deployFolder(t, EVENTS_DIST, STUB_CORE(true), true);
  const single = runEntry(f, { args: ["--model", "openai/example", "--attempts", "1", "--attempts-budget-usd", "2"] });
  assert.equal(single.code, 0, single.stderr);
  assert.deepEqual(single.result, { status: "completed", turns: 2, toolCalls: 1, toolFailures: 0,
    attempts: { attemptsRun: 1, attemptsPassedOwnCheck: 1, selectedIndex: 0, selectorRanTests: true, selectorHiddenTestsAbsent: true,
      budgetStops: 0, perAttempt: [{ costUsd: 0.25, ms: 2 }] },
    usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.25 }, startedAtMs: 100, endedAtMs: 200,
    routeAudit: {
      model: { given: "openai/example", matched: "unlisted" },
      baseUrl: "https://provider.invalid",
      window: { contextTokens: null, configuredContextTokens: 180000, source: "default", basis: "default" },
      replay: { enabled: true, source: "default" }
    },
    warnings: [] });
  const copies = runEntry(f, { args: ["--model", "openai/example", ...COPY_FLAGS] });
  assert.equal(copies.code, 0, copies.stderr);
  assert.deepEqual(copies.result.attempts, { attemptsRun: 2, attemptsPassedOwnCheck: 1, selectedIndex: 0, selectorRanTests: true,
    selectorHiddenTestsAbsent: true, budgetStops: 0, perAttempt: [{ costUsd: 0.25, ms: 2 }, { costUsd: 0.25, ms: 2 }] });
  assert.equal(copies.result.usage.costUsd, 0.5);
  assert.equal(Object.hasOwn(copies.result.usage, "costUsdLowerBound"), false);
});

test("copy modes report tokens summed over every copy, the same calls the summed cost covers", (t) => {
  const f = deployFolder(t, EVENTS_DIST, STUB_CORE(true), true);
  const reply = (inputTokens, outputTokens, reasoningTokens) => ({ usage: { inputTokens, outputTokens, ...(reasoningTokens ? { reasoningTokens } : {}) } });
  const drive = JSON.stringify(["generate", "stream"]); // two replies per copy
  const replies = [reply(100, 20), reply(200, 30, 5), reply(300, 40), reply(400, 50, 7)];
  for (const flags of [COPY_FLAGS, ["--swarm", ...COPY_FLAGS]]) {
    const run = runEntry(f, { args: ["--model", "openai/example", ...flags], env: { TEST_DRIVE: drive, TEST_REPLIES: JSON.stringify(replies) } });
    assert.equal(run.code, 0, run.stderr);
    // Reasoning counts as output, as the harness counts a run's usage.
    assert.deepEqual(run.result.usage, { inputTokens: 1000, outputTokens: 152, costUsd: 0.5 });
  }
  // A reply without usage leaves the token counts out rather than writing a partial sum.
  const partial = runEntry(f, { args: ["--model", "openai/example", ...COPY_FLAGS],
    env: { TEST_DRIVE: drive, TEST_REPLIES: JSON.stringify([reply(100, 20), { noUsage: true }, reply(300, 40), reply(400, 50)]) } });
  assert.equal(partial.code, 0, partial.stderr);
  assert.deepEqual(partial.result.usage, { costUsd: 0.5 });
  // A budgeted single runs in the real workdir: its own counts match its own cost and stay as they were.
  const single = runEntry(f, { args: ["--model", "openai/example", "--attempts", "1", "--attempts-budget-usd", "2"],
    env: { TEST_DRIVE: drive, TEST_REPLIES: JSON.stringify(replies) } });
  assert.equal(single.code, 0, single.stderr);
  assert.deepEqual(single.result.usage, { inputTokens: 10, outputTokens: 5, costUsd: 0.25 });
});

test("--swarm-critic review is refused outside swarm before imports", (t) => {
  const f = stub(t);
  for (const flags of [[], ["--attempts", "2", "--attempts-budget-usd", "2", "--deadline-sec", "120"]]) {
    const run = f.run({ extra: [...flags, "--swarm-critic", "review"] });
    assert.equal(run.code, 2, run.stderr);
    assert.deepEqual(run.result, USAGE_ERROR);
    assert.deepEqual(run.imported, []);
    assert.equal(run.ran, false);
  }
});

test("a deployment without swarm tools cannot run an isolated agent as swarm", (t) => {
  const old = STUB_DIST + `
    export async function runAttempts(makeAgent, task) {
      const agent = makeAgent({ traceSinks: [], wrapProvider: p => p });
      return { result: await agent.runTask(task) };
    }
  `;
  const f = deployFolder(t, old, STUB_CORE(true), true);
  const run = runEntry(f, { args: ["--model", "openai/example", "--swarm", "--attempts-budget-usd", "2", "--deadline-sec", "120"] });
  assert.equal(run.code, 1);
  assert.equal(run.ran, false);
  assert.equal(run.result.status, "failed");
});

test("attempt conflicts and bad limits preserve the fixed usage refusal", (t) => {
  const f = stub(t);
  for (const flags of [["--arm", "S1"], ["--arm", "T"], ["--arm", "T-int"], ["--mcp-config", "fixture"],
    ["--profile", "society~no-foraging"], ["--society-seats", "2"], ["--attempts", "0"], ["--attempts", "9"],
    ["--swarm=false"], ["--attempts-budget-sec", "31"], ["--attempts-budget-usd=-1"], ["--attempts-other"]]) {
    const run = f.run({ extra: ["--swarm", "--attempts-budget-usd", "2", "--deadline-sec", "90", ...flags],
      env: { OPENAI_API_KEY: "" } });
    assertRefusal(run, `--attempts is refused: ${ATTEMPTS_HINT}`, { noImports: true });
  }
});

test("--arm SK is refused with no import of the harness or core and no model call", (t) => {
  const f = stub(t);
  assertRefusal(f.run({ extra: ["--arm", "SK"] }), `--arm SK is refused: ${ATTEMPTS_HINT}`, { noImports: true });
  assertRefusal(f.run({ extra: ["--arm=SK", "--profile", "society"] }), `--arm SK is refused: ${ATTEMPTS_HINT}`, { noImports: true });
});

test("--arm with any other word is refused with no import and no model call", (t) => {
  const f = stub(t);
  for (const word of ["s1", "t", "T-INT", "S2", "", "SK ", "fixture-arm"]) {
    const run = f.run({ extra: ["--arm", word] });
    assertRefusal(run, "--arm expects S1, T or T-int", { noImports: true });
    assert.doesNotMatch(run.resultText + run.stderr, /fixture-arm/);
  }
});

test("--arm S1 takes no team flag and no society profile", (t) => {
  const f = stub(t);
  const line = "--arm S1 takes no team flag and no society profile";
  assertRefusal(f.run({ extra: ["--arm", "S1", "--profile", "society"] }), line);
  assertRefusal(f.run({ extra: ["--arm", "S1", "--profile", "full", "--society-width", "2"] }), line);
  assertRefusal(f.run({ extra: ["--arm", "S1", "--society-integrator", "rewrite"] }), line);
});

test("--arm T needs a society profile and --society-integrator rewrite, given explicitly", (t) => {
  const f = stub(t);
  const line = "--arm T needs a society profile and --society-integrator rewrite";
  assertRefusal(f.run({ extra: ["--arm", "T", "--profile", "full"] }), line);
  assertRefusal(f.run({ extra: ["--arm", "T", "--profile", "society"] }), line); // the default mode does not count
  assertRefusal(f.run({ extra: ["--arm", "T", "--profile", "society", "--society-integrator", "verifier-only"] }), line);
  assertRefusal(f.run({ extra: ["--arm", "T", "--profile", "full", "--society-integrator", "rewrite"] }), line);
});

test("--arm T-int needs a society profile and --society-integrator verifier-only, given explicitly", (t) => {
  const f = stub(t);
  const line = "--arm T-int needs a society profile and --society-integrator verifier-only";
  assertRefusal(f.run({ extra: ["--arm", "T-int", "--profile", "full"] }), line);
  assertRefusal(f.run({ extra: ["--arm", "T-int", "--profile", "society"] }), line);
  assertRefusal(f.run({ extra: ["--arm", "T-int", "--profile", "society", "--society-integrator", "rewrite"] }), line);
});

test("an unknown option is still a usage error with exit 1", (t) => {
  const run = stub(t).run({ extra: ["--bogus"] });
  assert.equal(run.code, 1);
  assert.deepEqual(run.result, USAGE_ERROR);
  assert.equal(run.ran, false);
});

// ---- Regression guards: pass at the red commit and at head --------------------------------------------------------

const TEAM_RESULT = {
  status: "completed", turns: 6, toolCalls: 3, toolFailures: 0, startedAtMs: 100, endedAtMs: 900,
  usage: { inputTokens: 30, outputTokens: 6, costUsd: 0.03 },
  output: "fixture-private-answer",
  societyWidth: { asked: 3, ran: 3 },
  societyMemberRuns: [{ subtaskId: "part-1", memberId: "harness:member-01", sessionId: "fixture-private-session" }],
  societyTelemetry: { integrator: { runs: 1, tokens: { input: 0, output: 0, total: 0 }, costUsd: 0,
    integratorMode: "verifier-only", integratorRan: true, integratorVerifyCalls: 1, integratorRewriteCalls: 0,
    memberConflict: true, memberConflictPaths: 2, integratorVerified: true, integratorChecksRun: 2 } }
};

test("REGRESSION GUARD: without --arm the result carries no receipt and no meter is installed", (t) => {
  const f = stub(t);
  for (const profile of ["full", "society"]) {
    const run = f.run({ extra: ["--profile", profile], env: { TEST_RESULT: JSON.stringify(TEAM_RESULT), TEST_DRIVE: '["generate"]',
      TEST_REPLIES: JSON.stringify([{ raw: { model: "example-model-1" }, usage: { inputTokens: 5 } }]) } });
    assert.equal(run.code, 0);
    assert.equal(Object.hasOwn(run.result, "runReceipt"), false);
    assert.doesNotMatch(run.resultText, /example-model-1|servedModels|meteredTokens/);
  }
  const full = f.run({ extra: ["--profile", "full"], env: { TEST_RESULT: JSON.stringify(TEAM_RESULT) } });
  assert.equal(full.resultText, JSON.stringify({ status: "completed", turns: 6, toolCalls: 3, toolFailures: 0,
    usage: { inputTokens: 30, outputTokens: 6, costUsd: 0.03 }, startedAtMs: 100, endedAtMs: 900,
    routeAudit: {
      model: { given: "openai/example/model", matched: "unlisted" },
      baseUrl: "https://provider.invalid",
      window: { contextTokens: null, configuredContextTokens: 180000, source: "default", basis: "default" },
      replay: { enabled: true, source: "default" }
    },
    warnings: [] }) + "\n");
});

// ---- G5: integrator mode handed and used (one test per row of the truth table) -------------------------------------

const ARM_T = ["--arm", "T", "--profile", "society", "--society-integrator", "rewrite"];
const ARM_TINT = ["--arm", "T-int", "--profile", "society", "--society-integrator", "verifier-only"];
const withResult = (result) => ({ TEST_RESULT: JSON.stringify({ status: "completed", turns: 1, toolCalls: 0, toolFailures: 0, startedAtMs: 1, endedAtMs: 2, ...result }) });
const receiptOf = (run) => {
  assert.equal(run.code, 0, run.stderr);
  assert.equal(typeof run.result.runReceipt, "object", "runReceipt is written with --arm");
  // The existing 64-hex partsSha256 is allowed; nothing else may look like an id.
  assert.doesNotMatch(run.resultText.replace(/"partsSha256":"[0-9a-f]{64}"/, "") + run.stderr, VALUE_FREE);
  return run.result.runReceipt;
};

test("integratorModeUsed is verifier-only when the integrator entry says so", (t) => {
  const receipt = receiptOf(stub(t).run({ extra: ARM_TINT, env: withResult({ societyTelemetry: { integrator: { runs: 1, integratorMode: "verifier-only" } } }) }));
  assert.equal(receipt.arm, "T-int");
  assert.equal(receipt.integratorModeHanded, "verifier-only");
  assert.equal(receipt.integratorModeUsed, "verifier-only");
});

test("integratorModeUsed is rewrite when an integrator entry has no mode and ran at least once", (t) => {
  const receipt = receiptOf(stub(t).run({ extra: ARM_T, env: withResult({ societyTelemetry: { integrator: { runs: 1, memberId: "harness:critic" } } }) }));
  assert.equal(receipt.arm, "T");
  assert.equal(receipt.integratorModeHanded, "rewrite");
  assert.equal(receipt.integratorModeUsed, "rewrite");
});

test("integratorModeUsed is none for a single-agent arm", (t) => {
  const receipt = receiptOf(stub(t).run({ extra: ["--arm", "S1", "--profile", "full"], env: withResult({}) }));
  assert.equal(receipt.arm, "S1");
  assert.equal(receipt.integratorModeHanded, "default");
  assert.equal(receipt.integratorModeUsed, "none");
});

test("integratorModeUsed is none for a team held at width one (no societyTelemetry)", (t) => {
  const receipt = receiptOf(stub(t).run({ extra: ARM_T, env: withResult({ societyWidth: { asked: 3, ran: 1, reason: "sharedWorkdir" } }) }));
  assert.equal(receipt.integratorModeHanded, "rewrite");
  assert.equal(receipt.integratorModeUsed, "none");
});

test("integratorModeUsed is none when rewrite was handed but no integrating run happened", (t) => {
  for (const integrator of [{ runs: 0 }, undefined]) {
    const receipt = receiptOf(stub(t).run({ extra: ARM_T, env: withResult({
      societyTelemetry: integrator === undefined ? { members: [] } : { integrator } }) }));
    assert.equal(receipt.integratorModeUsed, "none");
  }
});

// ---- G6: effort, handed model, served model and metered counts -----------------------------------------------------

test("the receipt names the handed model and the effort word, or default", (t) => {
  const f = stub(t);
  const bare = receiptOf(f.run({ extra: ["--arm", "S1"], env: withResult({}) }));
  assert.equal(bare.handedModel, "example/model");
  assert.equal(bare.effort, "default");
  const set = receiptOf(f.run({ model: "anthropic/claude-example-1", extra: ["--arm", "S1", "--effort", "high"], env: withResult({}) }));
  assert.equal(set.handedModel, "claude-example-1");
  assert.equal(set.effort, "high");
});

test("the receipt records whether the run reported a write guard", (t) => {
  const f = stub(t);
  const guard = { writeGuardEvaluations: 1, provenanceRefusals: 1, confirmRefusals: 0, repeatedReadBreaks: 0, events: [] };
  assert.equal(receiptOf(f.run({ extra: ["--arm", "S1"], env: withResult({ writeGuard: guard }) })).writeGuard, "on");
  assert.equal(receiptOf(f.run({ extra: ["--arm", "S1"], env: withResult({}) })).writeGuard, "off");
});

const REPLY = (model, usage) => ({ raw: { model, content: [{ text: "fixture-private-text" }], id: "fixture-private-id" }, usage });

test("the served model is read from each reply on generate and on stream, with counts and nothing else from the reply", (t) => {
  const f = stub(t);
  const replies = [
    REPLY("example-model-a", { inputTokens: 10, outputTokens: 2, reasoningTokens: 3, totalTokens: 15, cacheReadInputTokens: 4, cacheWriteInputTokens: 5, cacheWrite1hInputTokens: 6 }),
    REPLY("example-model-a", { inputTokens: 1, outputTokens: 1, totalTokens: 2, cacheReadInputTokens: 1, cacheWriteInputTokens: 0, cacheWrite1hInputTokens: 0 })
  ];
  const receipt = receiptOf(f.run({ extra: ["--arm", "S1"], env: { ...withResult({}), TEST_DRIVE: '["generate","stream"]', TEST_REPLIES: JSON.stringify(replies) } }));
  assert.deepEqual(receipt.servedModels, ["example-model-a"]);
  assert.equal(receipt.servedModelUnreadable, 0);
  assert.deepEqual(receipt.meteredTokens, { replies: 2, input: 11, output: 6, total: 17, cacheRead: 5, cacheWrite: 5, cacheWrite1h: 6,
    repliesWithoutUsage: 0, repliesWithoutCacheFields: 0 });
});

test("a thrown task keeps the arm audit and replies without inventing team telemetry", (t) => {
  const f = stub(t);
  const model = "openai/deepseek/deepseek-v4.1-flash";
  const env = { TEST_DRIVE: '["generate"]', TEST_THROW: "1",
    TEST_REPLIES: JSON.stringify([REPLY("example-model-a", { inputTokens: 3, outputTokens: 1, totalTokens: 4 })]) };
  for (const [arm, extra, mode] of [["S1", ["--arm", "S1"], "default"], ["T-int", ARM_TINT, "verifier-only"]]) {
    const run = f.run({ model, extra: [...extra, "--window=64000", "--replay-reasoning=off"], env });
    assert.equal(run.code, 1);
    assert.equal(run.result.errorClass, "runtime_error:Error");
    assert.equal(run.result.errorMessage, "fixture-private-failure");
    const { runReceipt, routeAudit } = run.result;
    assert.deepEqual(routeAudit.window, { contextTokens: 64000, source: "flag" });
    assert.deepEqual(routeAudit.replay, { enabled: false, source: "flag" });
    assert.deepEqual(runReceipt.routeAudit, routeAudit);
    assert.equal(runReceipt.arm, arm);
    assert.equal(runReceipt.integratorModeHanded, mode);
    assert.equal(runReceipt.integratorModeUsed, "none");
    assert.equal(runReceipt.meteredTokens.replies, 1);
    assert.deepEqual(runReceipt.servedModels, ["example-model-a"]);
    assert.equal(runReceipt.seatTokens, undefined);
    assert.doesNotMatch(JSON.stringify(runReceipt), /fixture-private/);
    assert.doesNotMatch(run.resultText + run.stderr, /unit-fixture/);
    assert.equal(run.stderr, "omega: runtime_error:Error: fixture-private-failure\n");
  }
});

test("a stream-only reply and a generate-only reply each count once", (t) => {
  const f = stub(t);
  const one = (drive) => receiptOf(f.run({ extra: ["--arm", "S1"], env: { ...withResult({}), TEST_DRIVE: drive,
    TEST_REPLIES: JSON.stringify([REPLY("example-model-b", { inputTokens: 3, outputTokens: 1, totalTokens: 4 })]) } }));
  for (const drive of ['["generate"]', '["stream"]']) {
    const receipt = one(drive);
    assert.deepEqual(receipt.servedModels, ["example-model-b"]);
    assert.equal(receipt.meteredTokens.replies, 1);
    assert.equal(receipt.meteredTokens.input, 3);
  }
});

test("a served model id that does not fit the pattern is counted as unreadable and never written", (t) => {
  const f = stub(t);
  const bad = ["has space", "x".repeat(101), "-leading", "fixture-ünï", 7, ""];
  const replies = [...bad.map((model) => REPLY(model, { inputTokens: 1, outputTokens: 1, totalTokens: 2 })), { raw: {}, usage: { inputTokens: 1 } },
    REPLY("example-model-c", { inputTokens: 1, outputTokens: 1, totalTokens: 2 })];
  const run = f.run({ extra: ["--arm", "S1"], env: { ...withResult({}), TEST_DRIVE: JSON.stringify(replies.map(() => "generate")), TEST_REPLIES: JSON.stringify(replies) } });
  const receipt = receiptOf(run);
  assert.deepEqual(receipt.servedModels, ["example-model-c"]);
  assert.equal(receipt.servedModelUnreadable, bad.length + 1);
  assert.doesNotMatch(run.resultText, /has space|leading|xxxxxxxx/);
});

test("served models are sorted and distinct, and more than four become exactly mixed", (t) => {
  const f = stub(t);
  const names = ["example-m-d", "example-m-b", "example-m-a", "example-m-b", "example-m-c"];
  const drive = (list) => ({ ...withResult({}), TEST_DRIVE: JSON.stringify(list.map(() => "generate")),
    TEST_REPLIES: JSON.stringify(list.map((model) => REPLY(model, { inputTokens: 1 }))) });
  assert.deepEqual(receiptOf(f.run({ extra: ["--arm", "S1"], env: drive(names) })).servedModels, ["example-m-a", "example-m-b", "example-m-c", "example-m-d"]);
  assert.deepEqual(receiptOf(f.run({ extra: ["--arm", "S1"], env: drive([...names, "example-m-e"]) })).servedModels, ["mixed"]);
});

test("replies with no usage, and usage without the cache fields, are counted, never read as zero", (t) => {
  const f = stub(t);
  const replies = [{ raw: { model: "example-model-d" }, noUsage: true },
    REPLY("example-model-d", { inputTokens: 4, outputTokens: 1, totalTokens: 5 }),
    REPLY("example-model-d", { inputTokens: 2, outputTokens: 1, totalTokens: 3, cacheReadInputTokens: 1, cacheWriteInputTokens: 1, cacheWrite1hInputTokens: 1 })];
  const receipt = receiptOf(f.run({ extra: ["--arm", "S1"], env: { ...withResult({}), TEST_DRIVE: '["generate","generate","generate"]', TEST_REPLIES: JSON.stringify(replies) } }));
  assert.equal(receipt.meteredTokens.replies, 3);
  assert.equal(receipt.meteredTokens.repliesWithoutUsage, 1);
  assert.equal(receipt.meteredTokens.repliesWithoutCacheFields, 1);
  assert.equal(receipt.meteredTokens.input, 6);
  assert.equal(receipt.meteredTokens.cacheRead, 1);
});

test("a reply whose usage lacks input or output counts is a reply without usage, and fractional spend tokens are dropped", (t) => {
  const f = stub(t);
  const replies = [REPLY("example-model-f", {}), REPLY("example-model-f", { inputTokens: 5, outputTokens: Number.NaN })];
  const receipt = receiptOf(f.run({ extra: ARM_TINT, env: { ...withResult({ societyTelemetry: { coordination: { tokens: { input: 1.5, output: 2, total: 3.5 } } } }),
    TEST_DRIVE: '["generate","generate"]', TEST_REPLIES: JSON.stringify(replies) } }));
  assert.equal(receipt.meteredTokens.repliesWithoutUsage, 2);
  assert.equal(receipt.meteredTokens.input, 0);
  assert.equal(receipt.coordinationTokens, "unknown");
});

test("the meter also works when the core build has no keepInternalCallsOnGenerate", (t) => {
  const f = stub(t, { withKeep: false });
  const receipt = receiptOf(f.run({ extra: ["--arm", "S1"], env: { ...withResult({}), TEST_DRIVE: '["generate","stream"]',
    TEST_REPLIES: JSON.stringify([REPLY("example-model-e", { inputTokens: 1, outputTokens: 0 }), REPLY("example-model-e", { inputTokens: 2, outputTokens: 0 })]) } }));
  assert.equal(receipt.meteredTokens.replies, 2);
  assert.equal(receipt.meteredTokens.input, 3);
});

// ---- G7: conflict counts -------------------------------------------------------------------------------------------

test("conflicts are counted: records, resolved, distinct open paths, and settled-without-check; paths are never written", (t) => {
  const conflicts = [{ path: "notes/a.txt", resolved: true }, { path: "notes/b.txt" }, { path: "notes/b.txt", resolved: false },
    { path: "notes/c.txt", resolved: "yes" }, { path: "notes/a.txt", resolved: true }];
  const receipt = receiptOf(stub(t).run({ extra: ARM_TINT, env: withResult({
    societyWork: { workDirectory: { conflicts }, conflictsSettledWithoutCheck: 2 } }) }));
  assert.deepEqual(receipt.conflicts, { recorded: 5, resolved: 2, openPaths: 2, settledWithoutCheck: 2 });
});

test("a conflict count is left out when the report is not whole, and settledWithoutCheck only when whole", (t) => {
  const f = stub(t);
  for (const work of [undefined, "x", { workDirectory: "x" }, { workDirectory: {} }, { workDirectory: { conflicts: "x" } }]) {
    const receipt = receiptOf(f.run({ extra: ARM_TINT, env: withResult(work === undefined ? {} : { societyWork: work }) }));
    assert.equal(Object.hasOwn(receipt, "conflicts"), false);
  }
  const part = receiptOf(f.run({ extra: ARM_TINT, env: withResult({ societyWork: { workDirectory: { conflicts: [] }, conflictsSettledWithoutCheck: "2" } }) }));
  assert.deepEqual(part.conflicts, { recorded: 0, resolved: 0, openPaths: 0 });
});

test("no conflict count and no seat tokens are written on the single-agent route", (t) => {
  const receipt = receiptOf(stub(t).run({ extra: ["--arm", "S1", "--profile", "full"], env: withResult({
    societyWork: { workDirectory: { conflicts: [{ path: "notes/a.txt" }] } }, societyMemberRuns: [] }) }));
  for (const key of ["conflicts", "seatTokens", "integratorTokens", "coordinationTokens", "verifierTokens"]) assert.equal(Object.hasOwn(receipt, key), false, key);
});

// ---- G2/G3: per-member token counts --------------------------------------------------------------------------------

const row = (subtaskId, memberId, usage) => ({ subtaskId, memberId, sessionId: "fixture-private-session", ...(usage === undefined ? {} : { usage }) });
const use = (input, output) => ({ inputTokens: input, outputTokens: output, totalTokens: input + output });

test("seat tokens group the member runs by member, ordered by member id, as 1-based seats, with cache unknown", (t) => {
  const receipt = receiptOf(stub(t).run({ extra: ARM_TINT, env: withResult({ societyMemberRuns: [
    row("part-1", "harness:member-02", use(10, 2)), row("part-2", "harness:member-01", use(4, 1)), row("part-3", "harness:member-02", use(6, 3)),
    row("part-4", "harness:member-03", use(1, 1))] }) }));
  assert.deepEqual(receipt.seatTokens, [
    { seat: 1, runs: 1, input: 4, output: 1, total: 5, cacheRead: "unknown", cacheWrite: "unknown" },
    { seat: 2, runs: 2, input: 16, output: 5, total: 21, cacheRead: "unknown", cacheWrite: "unknown" },
    { seat: 3, runs: 1, input: 1, output: 1, total: 2, cacheRead: "unknown", cacheWrite: "unknown" }]);
});

test("a seat with any run lacking well-formed usage is unknown, never 0", (t) => {
  const receipt = receiptOf(stub(t).run({ extra: ARM_TINT, env: withResult({ societyMemberRuns: [
    row("part-1", "harness:member-01", use(4, 1)), row("part-2", "harness:member-01"), row("part-3", "harness:member-02", { inputTokens: "7", outputTokens: 1, totalTokens: 8 }),
    row("part-4", "harness:member-03", use(2, 2))] }) }));
  assert.deepEqual(receipt.seatTokens.map((seat) => [seat.seat, seat.runs, seat.input, seat.output, seat.total]),
    [[1, 2, "unknown", "unknown", "unknown"], [2, 1, "unknown", "unknown", "unknown"], [3, 1, 2, 2, 4]]);
});

test("integrating rows are split out of the seats and give integratorTokens, under the same unknown rule", (t) => {
  const f = stub(t);
  const receipt = receiptOf(f.run({ extra: ARM_T, env: withResult({ societyMemberRuns: [
    row("part-1", "harness:member-01", use(4, 1)), row("(integrate)", "harness:member-01", use(30, 5)), row("(integrate)", "harness:member-02", use(1, 1))] }) }));
  assert.equal(receipt.seatTokens.length, 1);
  assert.equal(receipt.seatTokens[0].runs, 1);
  assert.deepEqual(receipt.integratorTokens, { runs: 2, input: 31, output: 6, total: 37 });
  const unknown = receiptOf(f.run({ extra: ARM_T, env: withResult({ societyMemberRuns: [row("(integrate)", "harness:member-01")] }) }));
  assert.deepEqual(unknown.integratorTokens, { runs: 1, input: "unknown", output: "unknown", total: "unknown" });
  assert.deepEqual(unknown.seatTokens, []);
  const none = receiptOf(f.run({ extra: ARM_TINT, env: withResult({ societyMemberRuns: [row("part-1", "harness:member-01", use(1, 1))] }) }));
  assert.equal(Object.hasOwn(none, "integratorTokens"), false);
});

test("coordination tokens come from the telemetry, else the society's own usage, else unknown; verifier tokens only when present", (t) => {
  const f = stub(t);
  const base = { societyMemberRuns: [] };
  const fromTelemetry = receiptOf(f.run({ extra: ARM_TINT, env: withResult({ ...base, societyOwnUsage: use(9, 9),
    societyTelemetry: { coordination: { tokens: { input: 3, output: 2, total: 5 } }, verifier: { tokens: { input: 7, output: 1, total: 8 } } } }) }));
  assert.deepEqual(fromTelemetry.coordinationTokens, { input: 3, output: 2, total: 5 });
  assert.deepEqual(fromTelemetry.verifierTokens, { input: 7, output: 1, total: 8 });
  const fromOwn = receiptOf(f.run({ extra: ARM_TINT, env: withResult({ ...base, societyOwnUsage: use(9, 4) }) }));
  assert.deepEqual(fromOwn.coordinationTokens, { input: 9, output: 4, total: 13 });
  assert.equal(Object.hasOwn(fromOwn, "verifierTokens"), false);
  const neither = receiptOf(f.run({ extra: ARM_TINT, env: withResult(base) }));
  assert.equal(neither.coordinationTokens, "unknown");
});

test("the receipt has no price or dollar field of its own", (t) => {
  const receipt = receiptOf(stub(t).run({ extra: ARM_TINT, env: withResult({ societyMemberRuns: [row("part-1", "harness:member-01", { ...use(1, 1), costUsd: 0.5 })],
    societyTelemetry: { coordination: { tokens: { input: 1, output: 1, total: 2 }, costUsd: 0.1 } } }) }));
  assert.doesNotMatch(JSON.stringify(receipt), /cost|usd|price|dollar/i);
});

// ---- The real harness on a scripted model -------------------------------------------------------------------------

function team(t, partCount = PARTS.length) {
  const deploy = deployFolder(t, `
    import * as harness from ${JSON.stringify(repoFile("packages/agent-harness/dist/index.js"))};
    export * from ${JSON.stringify(repoFile("packages/agent-harness/dist/index.js"))};
    export function resolveProfile(id) {
      const profile = harness.resolveProfile(id);
      return profile.society === false ? profile : { ...profile, organs: harness.leanProfile().organs, webSearch: false };
    }
  `, `
    import { functionModel } from ${JSON.stringify(repoFile("packages/core/dist/testing.js"))};
    const PLANNER = "You are the planner for a society of agents";
    const text = (message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content);
    function scripted(options) {
      return functionModel({ id: options.id, respond: async (request) => {
        const usage = { inputTokens: 10, outputTokens: 2, costUsd: 0.001 };
        const all = request.messages.map(text).join("\\n");
        if (all.includes(PLANNER)) {
          appendFileSync(process.env.TEST_CALLS, "planner\\n");
          return { content: JSON.stringify({ mode: "society", rationale: "the planner's own", subtasks: [] }), usage };
        }
        if (all.includes('{"scores":[')) {
          appendFileSync(process.env.TEST_CALLS, "bid\\n");
          const ids = [...all.matchAll(/^- id=(\\S+) \\|/gm)].map((match) => match[1]);
          return { content: JSON.stringify({ scores: ids.map((id) => ({ id, fitScore: 80, rationale: "any seat" })) }), usage };
        }
        if ((request.tools ?? []).length === 0) { appendFileSync(process.env.TEST_CALLS, "plain\\n"); return { content: "ok", usage }; }
        appendFileSync(process.env.TEST_CALLS, "tools\\n");
        await new Promise((resolve) => setTimeout(resolve, 50));
        return { content: "The part is written.", usage };
      } });
    }
    export class ChatCompletionsCompatibleProvider { constructor(options) { return scripted(options); } }
    export class AnthropicMessagesProvider { constructor(options) { return scripted(options); } }
  `);
  const root = folder(t, "omega-harbor-receipt-team-");
  const calls = join(root, "calls.txt");
  const partsPath = join(root, "parts.json");
  writeFileSync(partsPath, JSON.stringify({ parts: Array.from({ length: partCount }, (_, index) => ({ goal: `Write notes/note_${index + 1}.txt with note ${index + 1}` })) }));
  return { run(extra) {
    const workdir = mkdtempSync(join(root, "work-"));
    return runEntry(deploy, { args: ["--model", "openai/example/model", "--profile", "society", "--society-parts-file", partsPath, ...extra],
      env: { TEST_CALLS: calls }, workdir, timeout: 170_000 });
  } };
}

for (const [arm, mode] of [["T", "rewrite"], ["T-int", "verifier-only"]]) {
  test(`a scripted team under --arm ${arm} reports the mode it used, its seats, its conflicts and its metered replies`, { timeout: 400_000 }, (t) => {
    const f = team(t);
    const plain = f.run(["--society-integrator", mode]);
    const armed = f.run(["--arm", arm, "--society-integrator", mode]);
    assert.equal(armed.code, 0, armed.stderr + armed.resultText);
    const receipt = receiptOf(armed);
    assert.equal(receipt.arm, arm);
    assert.equal(receipt.integratorModeHanded, mode);
    assert.equal(receipt.integratorModeUsed, mode);
    assert.equal(receipt.seatTokens.length, 3);
    assert.equal(typeof receipt.conflicts, "object");
    assert.ok(receipt.meteredTokens.replies >= 1, JSON.stringify(receipt.meteredTokens));
    // Regression guard: --arm changes no run counts.
    assert.equal(armed.result.turns, plain.result.turns);
    assert.equal(armed.result.toolCalls, plain.result.toolCalls);
    // Compute and report only: the metered input against the sum of the receipt's own parts.
    const known = (value) => (typeof value === "number" ? value : 0);
    const sum = receipt.seatTokens.reduce((n, seat) => n + known(seat.input), 0) + known(receipt.integratorTokens?.input)
      + known(receipt.coordinationTokens?.input) + known(receipt.verifierTokens?.input);
    console.log(`reconcile ${arm}: meteredTokens.input=${receipt.meteredTokens.input} parts=${sum} replies=${receipt.meteredTokens.replies}`);
  });
}
