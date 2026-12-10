// Keyless test for cookbook 18. Run: node --test examples/cookbook/18-governed-coding-agent/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { tempDir } from "../_shared/fixtures.mjs";
import { scriptedModel } from "@omega/core/testing";
import { LESSON, createModel, rebootAndReadLog, recallLessons, runGovernedSession } from "./index.mjs";
import { FileMemoryStore } from "@omega/memory";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

const EXPECTED_LOG = [
  "recalled 0 prior lesson(s) before starting",
  "approval DENIED for write_file(../escape.txt)",
  "approval granted for write_file(hello.txt)"
];

test("the escape is refused, the file is written and verified, the receipt is promoted, the decisions are logged", async () => {
  const rootDir = tempDir("omega-cookbook-18-test-");
  const model = createModel();
  const { run, log, workspace, durable } = await runGovernedSession({ rootDir, model });

  assert.equal(durable, true);
  assert.equal(run.error, undefined);
  assert.equal(model.calls, 3);

  // The approval policy refused the escape before the tool ran, and the model's retry went through.
  assert.deepEqual(run.value.toolResults, [
    { name: "write_file", path: "../escape.txt", ok: false, error: "path escapes the workspace" },
    { name: "write_file", path: "hello.txt", ok: true, error: null }
  ]);
  assert.equal(existsSync(resolve(workspace, "../escape.txt")), false, "nothing landed outside the workspace");
  // The model saw the refusal before it retried, followed by the runtime's approval-boundary instruction.
  const shown = model.requests[1].messages;
  assert.deepEqual(JSON.parse(shown.filter((message) => message.role === "tool").at(-1).content), { approval: "rejected", reason: "path escapes the workspace" });
  assert.equal(shown.at(-1).role, "system");
  assert.match(shown.at(-1).content, /^\[Omega host instruction — approval boundary\] An action was refused by the approval gate/);
  assert.equal(run.value.answer, "done: hello.txt written after one refused attempt");

  // "Done" is the verifier's exit code, and the harness promoted that receipt.
  assert.equal(run.value.verified, "passed");
  assert.equal(run.receipts.length, 1);
  assert.equal(run.receipts[0].status, "passed");
  assert.equal(run.promotions[0].decision, "promote");

  // The tokens were charged to the process, and the workspace is gone once the run ends.
  assert.equal(run.value.tokens, 584);
  assert.equal(run.record.spend.tokens, 584);
  assert.equal(run.record.status, "stopped");
  assert.equal(existsSync(workspace), false);

  // Every approval decision is in the durable event log, in order.
  assert.deepEqual(log, EXPECTED_LOG);
});

test("the next process recalls the lesson, and a rebooted harness replays the event log", async () => {
  const rootDir = tempDir("omega-cookbook-18-test-");
  const memoryPath = join(rootDir, "agent-memory.json");
  const { scope } = await runGovernedSession({ rootDir, memoryPath, model: createModel() });

  assert.deepEqual(await recallLessons(memoryPath), [LESSON]);
  assert.deepEqual(await rebootAndReadLog(rootDir, scope), EXPECTED_LOG);

  // A second session on the same root starts with the lesson and does not bank it twice.
  const second = await runGovernedSession({ rootDir, memoryPath, model: createModel() });
  assert.equal(second.run.value.lessonsRecalled, 1);
  assert.equal(second.log[0], "recalled 1 prior lesson(s) before starting");
  // The store is sealed at rest, so read the records back through the store rather than parsing the file.
  const stored = await new FileMemoryStore(memoryPath, { lexical: true }).list("agent");
  assert.equal(stored.filter((record) => record.content === LESSON).length, 1, "the lesson is stored once");
});

test("a verifier that fails yields a failed receipt, and the promotion policy rejects it", async () => {
  const rootDir = tempDir("omega-cookbook-18-test-");
  const model = scriptedModel({
    id: "scripted-wrong-text",
    turns: [
      { content: "", toolCalls: [{ id: "w", name: "write_file", arguments: { path: "hello.txt", text: "something else" } }] },
      "done: hello.txt written"
    ]
  });
  const { run } = await runGovernedSession({ rootDir, model });
  assert.equal(run.error, undefined);
  assert.equal(run.value.answer, "done: hello.txt written", "the model claims success");
  assert.equal(run.value.verified, "failed", "the verifier disagrees");
  assert.equal(run.promotions[0].decision, "reject");
  assert.match(run.promotions[0].reason, /codes=\[failed_receipt\]/);
  assert.equal(run.record.status, "stopped", "a failed verification is a verdict, not a crash");
});

test("the budget is checked when spend is recorded: over budget, the process is killed before it verifies", async () => {
  const rootDir = tempDir("omega-cookbook-18-test-");
  const model = createModel();
  const { run, log } = await runGovernedSession({ rootDir, model, budget: { maxTokens: 500 } });

  assert.equal(model.calls, 3, "the model calls happened: the check runs after the loop, at recordSpend");
  assert.equal(run.error.code, "budget_exceeded");
  assert.equal(run.record.status, "killed");
  assert.equal(run.record.spend.tokens, 584);
  assert.deepEqual(run.receipts, [], "verify never ran");
  assert.deepEqual(run.promotions, []);
  assert.deepEqual(log, EXPECTED_LOG, "the decisions made before the kill are still in the log");
});

test("node examples/cookbook/18-governed-coding-agent/index.mjs prints the receipts, the log and the recall", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const child = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8", timeout: 60_000 });
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /^tool write_file\(\.\.\/escape\.txt\) ok=false -> path escapes the workspace$/m);
  assert.match(child.stdout, /^tool write_file\(hello\.txt\) ok=true$/m);
  assert.match(child.stdout, /^verified: passed \| promotion: promote \| tokens charged: 584$/m);
  assert.match(child.stdout, /^next process recalls: \["write_file only succeeds inside the workspace; \.\.\/ escape attempts are denied by the approval policy"\]$/m);
  assert.match(child.stdout, /^after reboot: 3 event\(s\) replayed$/m);
});
