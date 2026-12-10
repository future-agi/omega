import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const root = new URL("../../", import.meta.url);
const realCore = JSON.stringify(new URL("packages/core/dist/index.js", root).href);
const realHarness = JSON.stringify(new URL("packages/agent-harness/dist/index.js", root).href);

// Use the installed entry, real attempt runner and real retry/spend layers. Script the
// agent's requests and provider responses to make the reservation and settlement order observable.
function runReplay(t) {
  const scratch = new URL(".omega/harbor-budget-tests/", root);
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch.pathname, "replay-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entry = join(dir, "omega-entry.mjs");
  const workdir = join(dir, "work");
  const goal = join(dir, "goal.txt");
  const result = join(dir, "result.json");
  const events = join(dir, "events.jsonl");
  copyFileSync(new URL("./omega-entry.mjs", import.meta.url), entry);
  mkdirSync(workdir);
  mkdirSync(join(dir, "dist"));
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  writeFileSync(join(dir, "record.js"), `import { appendFileSync } from "node:fs";
    export const record = (...event) => appendFileSync(process.env.TEST_EVENTS, JSON.stringify(event) + "\\n");`);
  writeFileSync(join(dir, "dist/index.js"), `
    export * from ${realHarness};
    import { spendBudgetLedgerForProvider } from ${realCore};
    import { record } from "../record.js";
    let worker = 0;
    export function createHarnessAgent({ provider }) {
      const drive = worker++ === 0;
      return { async runTask() {
        if (drive) {
          const ledger = spendBudgetLedgerForProvider(provider);
          ledger.subscribe(event => {
            if (event.kind === "reserved") record("reserved", event.reservation.reservedSpend.usd);
            if (event.kind === "settled") record("settled", event.settlement.outcome, event.settlement.chargedSpend.usd);
          });
          const request = { messages: [{ role: "user", content: "Finish." }], maxOutputTokens: 1 };
          try {
            for await (const ignored of provider.stream(request)) { /* drain */ }
          } catch { /* the shared budget stop can abort the stream after settlement */ }
          try {
            await provider.generate(request);
            record("next request admitted");
          } catch (error) {
            record("next request refused", error.message);
          }
        }
        return { status: "completed", turns: 1, toolCalls: 0 };
      }};
    }
  `);
  const core = join(dir, "node_modules/@omega/core");
  mkdirSync(core, { recursive: true });
  writeFileSync(join(core, "package.json"), '{"type":"module","exports":"./index.js"}');
  writeFileSync(join(core, "index.js"), `
    export * from ${realCore};
    import * as real from ${realCore};
    import { record } from "../../../record.js";
    export const createRetryingModelProvider = (provider, options) =>
      real.createRetryingModelProvider(provider, { ...options, sleep: async () => {} });
    // One input plus one output token costs exactly $0.25 at the fixture rate.
    export const modelListPrice = () => ({ inputPerMillionUsd: 125_000, outputPerMillionUsd: 125_000 });
    const answer = { content: "blue", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, raw: { model: "fixture" } };
    export class ChatCompletionsCompatibleProvider {
      billing = "paid";
      honorsMaxOutputTokens = true;
      hardBudget = { estimateInputTokens: () => 1 };
      supports = ["text"];
      streams = 0;
      constructor(options) { this.id = options.id; }
      async *stream(request) {
        record("vendor stream", ++this.streams, request.maxOutputTokens);
        yield { kind: "model.stream.reasoning", content: "checking" };
        if (this.streams === 1) throw new real.ModelStreamInterruptedError(this.id, "chat.completions", "[DONE]");
        yield { kind: "model.stream.delta", content: "blue" };
        yield { kind: "model.stream.completed", response: answer };
      }
      async generate() {
        record("vendor generate");
        return answer;
      }
    }
  `);
  writeFileSync(goal, "Reply with the word blue.\n");
  const child = spawnSync(process.execPath, [entry, "--instruction-file", goal, "--workdir", workdir,
    "--model", "openai/fixture", "--result", result, "--profile", "lean", "--attempts", "2",
    "--attempts-budget-usd", "0.5", "--attempts-budget-sec", "10"], {
    cwd: workdir, encoding: "utf8", timeout: 20_000,
    env: { PATH: process.env.PATH, HOME: dir, OPENAI_API_KEY: "fixture-key", TEST_EVENTS: events, OMEGA_TRACE_EXPORT_MODE: "off" }
  });
  assert.equal(child.error, undefined, child.stderr);
  return { result: JSON.parse(readFileSync(result, "utf8")), events: readFileSync(events, "utf8").trim().split("\n").map(JSON.parse) };
}

test("Harbor copy attempts charge a reasoning-only replay per physical call and stop at the USD cap", (t) => {
  const { result, events } = runReplay(t);
  assert.deepEqual(events.slice(0, -1), [
    ["reserved", 0.25], ["vendor stream", 1, 1], ["settled", "failed", 0.25],
    ["reserved", 0.25], ["vendor stream", 2, 1], ["settled", "completed", 0.25],
  ]);
  assert.equal(events.at(-1)[0], "next request refused");
  assert.match(events.at(-1)[1], /attempts budget is reached/);
  assert.equal(result.attempts.attemptsRun, 2);
  assert.deepEqual(result.attempts.perAttempt.map(row => row.costUsd), [0.5, 0]);
  assert.deepEqual(result.usage, { inputTokens: 1, outputTokens: 1, tokensLowerBound: true, callsWithUnknownTokens: 1, costUsd: 0.5 });
});
