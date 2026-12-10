// The verified-tree example, keyless: a scripted model plays the publisher, the decomposer and the
// verifier through routed wire replay; the tools, the approval gate, the sandbox, the authored checks
// and the file-backed memory are real.
import assert from "node:assert/strict";
import { test } from "node:test";
import { FileVerifiedTreeMemory, goalKeyOf, inputHashOf } from "@omega/core";
import { MODELS } from "../../_shared/models.ts";
import { lastUserText, withRoutedReplay } from "@omega/core/testing";
import { main as output } from "./verified-tree-output.ts";
import { MODEL, PRICES_GOAL, SUMMARY_GOAL, responder } from "./verified-tree-replies.ts";
import { GOAL, main } from "./verified-tree.ts";

export const EXPECTED = [
  "run 1 rejected: n1 attempt 1: INSUFFICIENT: prices.json and summary.txt do not exist yet",
  "run 1 rejected: n3 attempt 1: FAIL: summary.txt says 1748, the catalog totals 1749 cents",
  "run 1 root     n1: verified, 1 attempt(s)",
  "run 1 prices   n2: verified, 1 attempt(s)",
  "run 1 summary  n3: verified, 2 attempt(s)",
  "run 2 root     verified true, recalled; events: enter, recall, certify",
  "memory:        3 verified results, 1 decomposition"
];

test("run 1 splits, retries and verifies the tree; run 2 recalls it and checks it again with one verifier call", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withRoutedReplay(MODEL, responder(), () => main(MODEL));
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.equal(result.first.verified, true);
  assert.deepEqual(result.files, { prices: '{"A1":450,"B2":1200,"C3":99}', summary: "1749" });
  assert.equal(requests.length, 14, "13 requests belong to run 1; run 2 made one");
  assert.ok(lastUserText(requests[13]!.view).startsWith(`TASK CONTRACT (what the deliverable must satisfy):\n${GOAL}`),
    "run 2's one request is the verifier writing the root's check again");
  assert.equal(result.second.nodes.length, 1, "run 2 never split the goal");
  assert.deepEqual([...result.approvals].sort(), ["prices.json", "summary.txt", "summary.txt"],
    "the release policy was asked before each of the three writes");
});

test("the retry is shown the check's evidence, and the evidence names the gap, not the fix", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withRoutedReplay(MODEL, responder(), () => main(MODEL));
  const retry = requests.find((request) =>
    lastUserText(request.view).startsWith(SUMMARY_GOAL) &&
    lastUserText(request.view).includes("YOUR PREVIOUS ATTEMPT WAS REJECTED"))!;
  assert.match(lastUserText(retry.view), /summary\.txt says 1748, the catalog totals 1749 cents/);
  const decomposer = requests.filter((request) =>
    lastUserText(request.view).startsWith("Decompose this goal"));
  assert.equal(decomposer.length, 1);
  assert.match(lastUserText(decomposer[0]!.view), /Reply with ONLY a JSON array of 2–3 objects/);
});

test("the two parts run at the same time", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withRoutedReplay(MODEL, responder(), () => main(MODEL));
  const tasks = requests.map((request) => lastUserText(request.view));
  const firstSummary = tasks.findIndex((task) => task.startsWith(SUMMARY_GOAL));
  const pricesDone = tasks.findIndex((task, index) =>
    task.startsWith(PRICES_GOAL) && requests[index]!.view.toolResults.length === 1);
  assert.ok(firstSummary < pricesDone, "the summary part starts before the prices part finishes");
});

test("memory is keyed on the goal and its inputs; a decomposition is kept as goal keys", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withRoutedReplay(MODEL, responder(), () => main(MODEL));
  const memory = new FileVerifiedTreeMemory(result.memoryFile);
  assert.ok(memory.recallVerified(goalKeyOf(GOAL), inputHashOf({ catalog: "v7" })));
  assert.equal(memory.recallVerified(goalKeyOf(GOAL), inputHashOf({ catalog: "v8" })), undefined);
  const [split] = memory.snapshot().decompositions;
  assert.deepEqual(split!.subgoals, [goalKeyOf(PRICES_GOAL), goalKeyOf(SUMMARY_GOAL)]);
  assert.equal(split!.successCount, 1);
});

test("the same tree on another provider: only the model string changes", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withRoutedReplay(MODELS.anthropic, responder(), () => main(MODELS.anthropic));
  assert.deepEqual(result.lines, EXPECTED);
});

test("the output script prints the same lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});
