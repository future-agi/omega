import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

// Run the exact installed Harbor headless entry, real built harness/runtime/tools and retry
// wrapper. Only the external provider and retry sleep are deterministic stand-ins. No network.
function runEntry(t, status, failures, retryAfterMs = 1000,
  check = JSON.stringify({ passed: true, confidence: 1, issues: [], feedback: "ok" })) {
  const root = new URL("../../", import.meta.url);
  const scratch = new URL(".omega/transient-retry-budget/", root);
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch.pathname, "harbor-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  copyFileSync(new URL("./omega-entry.mjs", import.meta.url), join(dir, "omega-entry.mjs"));
  mkdirSync(join(dir, "dist"));
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  writeFileSync(join(dir, "dist/index.js"), `export * from ${JSON.stringify(new URL("packages/agent-harness/dist/index.js", root).href)};`);
  const core = join(dir, "node_modules/@omega/core");
  mkdirSync(core, { recursive: true });
  writeFileSync(join(core, "package.json"), '{"type":"module","exports":"./index.js"}');
  writeFileSync(join(core, "index.js"), `
    export * from ${JSON.stringify(new URL("packages/core/dist/index.js", root).href)};
    import * as real from ${JSON.stringify(new URL("packages/core/dist/index.js", root).href)};
    import { appendFileSync, readFileSync } from "node:fs";
    const record = (v) => appendFileSync(process.env.TEST_EVENTS, JSON.stringify(v) + "\\n");
    export const createRetryingModelProvider = (p, options) => real.createRetryingModelProvider(p, {
      ...options, random: () => 0.5, sleep: async (ms) => { record({ wait: ms }); }
    });
    export class ChatCompletionsCompatibleProvider {
      supports = ["text"]; turn = 0; failures = 0;
      constructor(options) { this.id = options.id; }
      async generate(request) {
        if (!request.tools.some((tool) => tool.name === "file_write")) {
          return { content: ${JSON.stringify(check)} };
        }
        record({ turn: this.turn, messages: request.messages.length });
        if (this.turn === 3 && this.failures++ < ${failures}) {
          record({ failure: ${status}, completedTools: readFileSync("effects.txt", "utf8") });
          throw Object.assign(new Error("fixture provider failure"), { status: ${status}, replaySafe: true, retryAfterMs: ${retryAfterMs} });
        }
        if (this.turn < 3) {
          const n = ++this.turn;
          return { content: "Record step.", toolCalls: [{ id: "step-" + n, name: "terminal_exec",
            arguments: { command: "sh", args: ["-c", "printf " + n + " >> effects.txt"] } }] };
        }
        this.turn++;
        return { content: "Completed all three steps." };
      }
    }
  `);
  writeFileSync(join(dir, "instruction.txt"), "Record three steps and finish.");
  const child = spawnSync(process.execPath, [join(dir, "omega-entry.mjs"),
    "--instruction-file", join(dir, "instruction.txt"), "--workdir", dir,
    "--model", "openai/fixture", "--profile", "full", "--result", join(dir, "result.json")], {
    cwd: dir, encoding: "utf8", timeout: 20000,
    env: { PATH: process.env.PATH, HOME: dir, OPENAI_API_KEY: "fixture-not-a-key",
      TEST_EVENTS: join(dir, "events.jsonl"), OMEGA_TRACE_EXPORT_MODE: "off" }
  });
  assert.equal(child.error, undefined, child.stderr);
  const result = JSON.parse(readFileSync(join(dir, "result.json"), "utf8"));
  const events = readFileSync(join(dir, "events.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  return { code: child.status, result, events, effects: readFileSync(join(dir, "effects.txt"), "utf8") };
}

test("Harbor headless entry with OMEGA_MODEL_RETRY=off sends an initial 429 only once", (t) => {
  const root = new URL("../../", import.meta.url);
  const scratch = new URL(".omega/retry-budget-optout/", root);
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch.pathname, "harbor-off-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  copyFileSync(new URL("./omega-entry.mjs", import.meta.url), join(dir, "omega-entry.mjs"));
  mkdirSync(join(dir, "dist"));
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  writeFileSync(join(dir, "dist/index.js"), `
    export const resolveProfile = (id) => ({ id });
    export const createHarnessAgent = ({ provider }) => ({ async runTask() {
      await provider.generate({ messages: [{ role: "user", content: "Finish." }] });
      return { status: "completed", turns: 1, toolCalls: 0 };
    }});
  `);
  const core = join(dir, "node_modules/@omega/core");
  mkdirSync(core, { recursive: true });
  writeFileSync(join(core, "package.json"), '{"type":"module","exports":"./index.js"}');
  writeFileSync(join(core, "index.js"), `
    export * from ${JSON.stringify(new URL("packages/core/dist/index.js", root).href)};
    import * as real from ${JSON.stringify(new URL("packages/core/dist/index.js", root).href)};
    import { appendFileSync } from "node:fs";
    let calls = 0;
    export class ChatCompletionsCompatibleProvider extends real.ChatCompletionsCompatibleProvider {
      constructor(options) { super({ ...options, fetch: async () => {
        appendFileSync(process.env.TEST_EVENTS, "fetch\\n");
        if (++calls === 1) return new Response(JSON.stringify({ error: { message: "rate limited" } }),
          { status: 429, headers: { "content-type": "application/json", "retry-after": "1" } });
        return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "Done." },
          finish_reason: "stop" }] }), { headers: { "content-type": "application/json" } });
      }}); }
    }
    export const createRetryingModelProvider = (provider, options) => real.createRetryingModelProvider(
      provider, { ...options, sleep: async () => {} });
  `);
  writeFileSync(join(dir, "instruction.txt"), "Finish.");
  const child = spawnSync(process.execPath, [join(dir, "omega-entry.mjs"),
    "--instruction-file", join(dir, "instruction.txt"), "--workdir", dir,
    "--model", "openai/fixture", "--result", join(dir, "result.json")], {
    cwd: dir, encoding: "utf8", timeout: 20000,
    env: { PATH: process.env.PATH, HOME: dir, OPENAI_API_KEY: "fixture-not-a-key",
      OMEGA_MODEL_RETRY: "off", TEST_EVENTS: join(dir, "events.txt") }
  });
  assert.equal(child.error, undefined, child.stderr);
  assert.equal(readFileSync(join(dir, "events.txt"), "utf8"), "fetch\n", "must not resend the refused request");
  assert.equal(child.status, 1);
  assert.equal(JSON.parse(readFileSync(join(dir, "result.json"), "utf8")).status, "failed");
});

for (const [name, status, failures] of [["one 502", 502, 1], ["two 429 with Retry-After", 429, 2],
  ["56 transient 429s beyond the old retry limit", 429, 56]]) {
  test(`Harbor headless entry recovers mid-run from ${name} without replaying tools or losing turns`, (t) => {
    const run = runEntry(t, status, failures);
    assert.equal(run.result.status, "completed");
    assert.equal(run.code, 0);
    // Full profile: the fixture's reply to the check holds no verdict, so the answer is delivered at once
    // (3 tool turns + answer).
    assert.equal(run.result.verificationVerdict, "unverified");
    assert.equal(run.result.turns, 4);
    assert.equal(run.result.turns, run.events.filter((e) => e.turn !== undefined).length - failures);
    assert.equal(run.result.toolCalls, 3);
    assert.equal(run.effects, "123");
    assert.equal(run.events.filter((e) => e.failure).length, failures);
    assert.ok(run.events.filter((e) => e.failure).every((e) => e.completedTools === "123"));
    assert.ok(run.events.filter((e) => e.wait !== undefined).every((e) => e.wait >= 1000));
  });
}

test("Harbor headless entry keeps its repair round when the check rejects the answer", (t) => {
  const run = runEntry(t, 502, 1, 1000, "VERDICT: WRONG\nFLAW: step two was not recorded");
  assert.equal(run.result.status, "completed");
  assert.equal(run.code, 0);
  assert.equal(run.result.verificationVerdict, "refuted");
  // One repair turn and core's two default continuations follow the final answer (3 tool turns + answer + 1 + 2).
  assert.equal(run.result.turns, 7);
  assert.equal(run.result.turns, run.events.filter((e) => e.turn !== undefined).length - 1);
  assert.equal(run.events.filter((e) => e.failure).length, 1);
  assert.equal(run.result.toolCalls, 3);
  assert.equal(run.effects, "123");
});

test("Harbor headless entry fails a mid-run 401 immediately and retains completed turns", (t) => {
  const run = runEntry(t, 401, 1);
  assert.equal(run.code, 1);
  assert.equal(run.result.status, "failed");
  assert.ok(run.result.turns >= 3);
  assert.equal(run.result.toolCalls, 3);
  assert.equal(run.effects, "123");
  assert.equal(run.events.filter((e) => e.failure).length, 1);
  assert.equal(run.events.filter((e) => e.wait !== undefined).length, 0);
});

test("Harbor headless entry stops an ongoing outage within ten minutes of scheduled waits", (t) => {
  const run = runEntry(t, 503, 1000, 60000);
  assert.equal(run.result.status, "failed");
  const waits = run.events.filter((e) => e.wait !== undefined).map((e) => e.wait);
  assert.equal(waits.reduce((a, b) => a + b, 0), 600000);
  assert.equal(run.events.filter((e) => e.failure).length, 11);
  assert.equal(run.effects, "123");
  assert.ok(run.result.turns >= 3);
});
