// What maxTurns, a task's maxTurns, toolConcurrency and completionInstructions change.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "node:test";
import type { ModelResponse } from "@omega/core";
import { standInModel, type StandInModel } from "../stand-in-model.ts";
import { main, peak } from "./turns.ts";

const threeLookups: ModelResponse = {
  content: "",
  toolCalls: ["a", "b", "c"].map((key, i) => ({ id: `call-${i}`, name: "slow_lookup", arguments: { key } }))
};

test("maxTurns caps the loop, a task's maxTurns overrides it, and the completion text is appended", async (t) => {
  const models: StandInModel[] = [];
  const { capped, tighter, workdir } = await main(() => {
    models.push(standInModel([threeLookups]));
    return models.at(-1)!;
  }, 1);
  t.after(() => rmSync(workdir, { recursive: true, force: true }));
  const requests = models[0]!.requests;
  // A model that never stops calling tools: after 3 turns the next one must answer, and it does not.
  assert.equal(capped.status, "budget_exhausted");
  assert.equal(capped.error, "The model called a tool during the required final-response turn 4.");
  assert.equal(tighter.status, "budget_exhausted");
  assert.equal(tighter.error, "The model called a tool during the required final-response turn 2.");
  assert.equal(requests[0]!.agent.instructions, "You look keys up.\n\nBefore you answer, check every value you looked up.");
});

test("toolConcurrency is how many read-only calls of one turn run at the same time", async (t) => {
  for (const [concurrency, expected] of [[1, 1], [3, 3]] as const) {
    peak.calls = 0;
    const { workdir } = await main(() => standInModel([threeLookups, { content: "A B C" }]), concurrency);
    t.after(() => rmSync(workdir, { recursive: true, force: true }));
    assert.equal(peak.calls, expected);
  }
});
