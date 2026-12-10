import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Copy-mode token counts against the summed cost. The ledger charges a dispatched call that fails, or is cut, its full
// reservation, so the token counts must cover that call too: its tokens when the provider reports them on the error,
// otherwise a lower-bound mark with the count of calls whose tokens are unknown. Stub deploy folders replace the harness
// and core: a scripted runAttempts drives each copy's provider, and the stub provider replays TEST_REPLIES. No model call.

function deployFolder(t) {
  const dir = mkdtempSync(join(tmpdir(), "omega-harbor-tokens-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entry = join(dir, "omega-entry.mjs");
  copyFileSync(new URL("./omega-entry.mjs", import.meta.url), entry);
  mkdirSync(join(dir, "dist"));
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  writeFileSync(join(dir, "dist/index.js"), STUB_DIST);
  const core = join(dir, "node_modules/@omega/core");
  mkdirSync(core, { recursive: true });
  writeFileSync(join(core, "package.json"), '{"type":"module","exports":"./index.js"}');
  writeFileSync(join(core, "index.js"), STUB_CORE);
  const instruction = join(dir, "instruction.txt");
  writeFileSync(instruction, "Write the notes.\n", "utf8");
  return { dir, entry, instruction, result: join(dir, "result.json") };
}

function runEntry(deploy, args, env = {}) {
  rmSync(deploy.result, { force: true });
  const child = spawnSync(process.execPath, [deploy.entry, "--instruction-file", deploy.instruction, "--workdir", deploy.dir,
    "--result", deploy.result, "--model", "openai/example", ...args], {
    cwd: deploy.dir, encoding: "utf8", timeout: 20_000,
    env: { PATH: process.env.PATH, OPENAI_API_KEY: "unit-fixture", OPENAI_BASE_URL: "https://provider.invalid/v1",
      OMEGA_TRACE_EXPORT_MODE: "off", ...env }
  });
  assert.equal(child.error, undefined);
  const resultText = readFileSync(deploy.result, "utf8");
  return { code: child.status, result: JSON.parse(resultText), resultText, stderr: child.stderr };
}

// The stub provider replays TEST_REPLIES, one per call in order, shared by every copy:
// - { usage }                 a completed reply with those counts;
// - { fail: true, usage? }    a dispatched call that fails; the thrown error carries `usage` when given;
// - { cut: true, usage? }     a call cut in flight (an AbortError), with `usage` on the error when given;
// - { pending: true }         a call with no reply or error at receipt time.
// A failing stream yields one delta first, so the call fails after the provider started answering.
const STUB_CORE = `
  const replies = () => JSON.parse(process.env.TEST_REPLIES ?? "[]");
  let next = 0;
  const failure = (r) => {
    const error = new Error(r.cut ? "The operation was aborted." : "provider fixture failure");
    if (r.cut) error.name = "AbortError";
    if (r.usage !== undefined) error.usage = r.usage;
    return error;
  };
  const take = () => replies()[next++] ?? {};
  const answer = (r) => ({ content: "ok", ...(r.noUsage ? {} : { usage: r.usage ?? {} }), raw: { model: "example" } });
  const held = new Promise(() => {});
  class Provider {
    constructor(options) { this.options = options; this.id = options.id; }
    async generate() {
      const r = take();
      if (r.pending) await held;
      if (r.fail || r.cut) throw failure(r);
      return answer(r);
    }
    async *stream() {
      const r = take();
      yield { kind: "model.stream.delta" };
      if (r.pending) await held;
      if (r.fail || r.cut) throw failure(r);
      yield { kind: "model.stream.completed", response: answer(r) };
    }
  }
  export class ChatCompletionsCompatibleProvider extends Provider {}
  export class AnthropicMessagesProvider extends Provider {}
  export const createRetryingModelProvider = (provider) => provider;
  export const modelRetryEnabled = () => true;
  export const withVendorToolChoiceNoneRecovery = (_vendor, provider) => provider;
  export const withRefusedRetry = (options) => options;
  export const keepInternalCallsOnGenerate = (_original, layered) => layered;
  export const modelContextWindow = () => ({ tokens: 180000, source: "default" });
  export const redactSecretsInText = (text) => text;
  export async function connectOmegaMcpServers() { throw new Error("no MCP in these tests"); }
`;

// Each agent runs the TEST_DRIVE steps on its provider. A failed call is caught so the copy goes on, as a harness
// turn records a model failure. runAttempts runs every copy, then returns the summed cost the ledger reported.
const STUB_DIST = `
  export function resolveProfile(id) { return { id, maxTurns: 24 }; }
  export function criticProfile(profile) { return profile; }
  export function createHarnessAgent(options) {
    return { async runTask() {
      for (const step of JSON.parse(process.env.TEST_DRIVE ?? "[]")) {
        try {
          const request = { messages: [] };
          if (step === "generate") await options.provider.generate(request);
          else if (step === "pending-generate") void options.provider.generate(request);
          else if (step === "pending-stream" || step === "completed-stream") {
            const events = options.provider.stream(request)[Symbol.asyncIterator]();
            await events.next(); // delta
            if (step === "pending-stream") void events.next();
            else await events.next(); // completed event; the iterator has not closed
          } else if (step === "unused-stream") options.provider.stream(request);
          else for await (const _event of options.provider.stream(request)) { /* drained */ }
        } catch { /* the copy records a failed model call and goes on */ }
      }
      return { status: "completed", turns: 2, toolCalls: 1, toolFailures: 0, startedAtMs: 100, endedAtMs: 200,
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, costUsd: 0.25 } };
    }};
  }
  export async function runAttempts(makeAgent, task, options) {
    for (let index = 0; index < options.attempts; index++) {
      await makeAgent({ index, traceSinks: [], wrapProvider: (provider) => provider, ...(options.swarm ? { swarm: { tools: [index] } } : {}) }).runTask(task);
    }
    if (process.env.TEST_UNSETTLED) options.onEvent({ kind: "attempts.cost_unsettled", count: Number(process.env.TEST_UNSETTLED) });
    const row = { costUsd: 0.25, ms: 2 };
    return { result: { status: "completed", turns: 2, toolCalls: 1, toolFailures: 0, startedAtMs: 100, endedAtMs: 200,
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, costUsd: 0.25 * options.attempts } },
      attempts: { attemptsRun: options.attempts, attemptsPassedOwnCheck: 1, selectedIndex: 0, selectorRanTests: true,
        selectorHiddenTestsAbsent: true, budgetStops: 0, perAttempt: Array.from({ length: options.attempts }, () => row) } };
  }
`;

const COPY_FLAGS = ["--attempts", "2", "--attempts-budget-usd", "2", "--deadline-sec", "120"];
const MODES = [["isolated copies", COPY_FLAGS], ["swarm", ["--swarm", ...COPY_FLAGS]]];
const DRIVE = JSON.stringify(["generate", "stream"]); // two calls per copy, four in all
const ok = (inputTokens, outputTokens) => ({ usage: { inputTokens, outputTokens } });

test("copy modes count the tokens a failed call's error reports, in the same sum the cost covers", (t) => {
  const f = deployFolder(t);
  // Copy 0: the generate call fails with usage on its error. Copy 1: the stream fails after a delta, usage on its error.
  const replies = [{ fail: true, usage: { inputTokens: 50, outputTokens: 3 } }, ok(200, 30), ok(300, 40),
    { fail: true, usage: { inputTokens: 60, outputTokens: 4 } }];
  for (const [mode, flags] of MODES) {
    const run = runEntry(f, flags, { TEST_DRIVE: DRIVE, TEST_REPLIES: JSON.stringify(replies) });
    assert.equal(run.code, 0, run.stderr);
    assert.deepEqual(run.result.usage, { inputTokens: 610, outputTokens: 77, costUsd: 0.5 },
      `${mode}: the failed calls' reported tokens are part of the token counts`);
  }
});

test("copy modes count a cut call's reported tokens, reasoning as output", (t) => {
  const f = deployFolder(t);
  const replies = [ok(100, 20), { cut: true, usage: { inputTokens: 70, outputTokens: 6, reasoningTokens: 2 } }, ok(300, 40), ok(400, 50)];
  for (const [mode, flags] of MODES) {
    const run = runEntry(f, flags, { TEST_DRIVE: DRIVE, TEST_REPLIES: JSON.stringify(replies) });
    assert.equal(run.code, 0, run.stderr);
    assert.deepEqual(run.result.usage, { inputTokens: 870, outputTokens: 118, costUsd: 0.5 },
      `${mode}: the cut call's reported tokens are part of the token counts`);
  }
});

test("copy modes mark the token counts as a lower bound when a failed or cut call reports no tokens", (t) => {
  const f = deployFolder(t);
  // One failed generate call and one cut stream, neither with usage: the known counts are a lower bound over two calls.
  const replies = [{ fail: true }, ok(200, 30), ok(300, 40), { cut: true }];
  for (const [mode, flags] of MODES) {
    const run = runEntry(f, flags, { TEST_DRIVE: DRIVE, TEST_REPLIES: JSON.stringify(replies) });
    assert.equal(run.code, 0, run.stderr);
    assert.deepEqual(run.result.usage, { inputTokens: 500, outputTokens: 70, tokensLowerBound: true, callsWithUnknownTokens: 2,
      costUsd: 0.5 }, `${mode}: calls in the cost with unknown tokens are marked`);
  }
  // One failed call with usage and one without: only the call without usage is unknown.
  const mixed = runEntry(f, COPY_FLAGS, { TEST_DRIVE: DRIVE,
    TEST_REPLIES: JSON.stringify([{ fail: true, usage: { inputTokens: 50, outputTokens: 3 } }, ok(200, 30), { fail: true }, ok(400, 50)]) });
  assert.equal(mixed.code, 0, mixed.stderr);
  assert.deepEqual(mixed.result.usage, { inputTokens: 650, outputTokens: 83, tokensLowerBound: true, callsWithUnknownTokens: 1,
    costUsd: 0.5 });
});

test("copy modes count each pending call with unknown tokens", (t) => {
  const f = deployFolder(t);
  const drive = JSON.stringify(["generate", "pending-generate", "pending-stream"]);
  const pending = { pending: true };
  const replies = [ok(100, 20), pending, pending, ok(200, 30), pending, pending];
  const runPending = (flags, replies) => runEntry(f, flags, { TEST_DRIVE: drive, TEST_REPLIES: JSON.stringify(replies), TEST_UNSETTLED: "2" });
  for (const [mode, flags] of MODES) {
    const run = runPending(flags, replies);
    assert.equal(run.code, 0, run.stderr);
    assert.equal(run.result.attempts.events.cost_unsettled, 2);
    assert.deepEqual(run.result.usage, { inputTokens: 300, outputTokens: 50, tokensLowerBound: true, callsWithUnknownTokens: 4,
      costUsd: 0.5, costUsdLowerBound: true }, `${mode}: four pending calls have unknown tokens`);
  }
  const mixed = runPending(COPY_FLAGS, [ok(100, 20), pending, pending, { fail: true }, pending, pending]);
  assert.equal(mixed.code, 0, mixed.stderr);
  assert.deepEqual(mixed.result.usage, { inputTokens: 100, outputTokens: 20, tokensLowerBound: true, callsWithUnknownTokens: 5,
    costUsd: 0.5, costUsdLowerBound: true });
});

test("a completed event or an unused stream does not count as a pending call", (t) => {
  const run = runEntry(deployFolder(t), COPY_FLAGS, { TEST_DRIVE: JSON.stringify(["completed-stream", "unused-stream"]),
    TEST_REPLIES: JSON.stringify([ok(100, 20), ok(200, 30)]) });
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(run.result.usage, { inputTokens: 300, outputTokens: 50, costUsd: 0.5 });
});

test("REGRESSION GUARD: runs where every call completes, and runs outside copy modes, keep the usage shape", (t) => {
  const f = deployFolder(t);
  const replies = [ok(100, 20), ok(200, 30), ok(300, 40), ok(400, 50)];
  for (const [mode, flags] of MODES) {
    const run = runEntry(f, flags, { TEST_DRIVE: DRIVE, TEST_REPLIES: JSON.stringify(replies) });
    assert.equal(run.code, 0, run.stderr);
    assert.deepEqual(run.result.usage, { inputTokens: 1000, outputTokens: 140, costUsd: 0.5 }, mode);
    assert.doesNotMatch(run.resultText, /tokensLowerBound|callsWithUnknownTokens/);
  }
  // A completed reply without usage still leaves both token counts out, with no new field.
  const partial = runEntry(f, COPY_FLAGS, { TEST_DRIVE: DRIVE,
    TEST_REPLIES: JSON.stringify([ok(100, 20), { noUsage: true }, ok(300, 40), ok(400, 50)]) });
  assert.equal(partial.code, 0, partial.stderr);
  assert.deepEqual(partial.result.usage, { costUsd: 0.5 });
  // A budgeted single and a run without attempts report their own run's counts, failed call or not.
  for (const flags of [["--attempts", "1", "--attempts-budget-usd", "2"], []]) {
    const run = runEntry(f, flags, { TEST_DRIVE: DRIVE, TEST_REPLIES: JSON.stringify([{ fail: true }, { cut: true }]) });
    assert.equal(run.code, 0, run.stderr);
    assert.deepEqual(run.result.usage, { inputTokens: 10, outputTokens: 5, costUsd: 0.25 });
  }
});
