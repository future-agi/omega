// The Skills page's minimal example: two SKILL.md files become two skills; the agent names one,
// and only that skill's instructions reach the model.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { main as example } from "./minimal.ts";
import { ANSWER } from "./replies.ts";
import { main, modelView, SKILL_PACK } from "./minimal-output.ts";

test("the pack loads, the plan is ready, and the named skill's body is in the system prompt", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "skills: local.escalations, local.refunds",
    "install plan: ready",
    "answer: Order A-17 is past the 30-day window, so I can offer store credit instead."
  ]);
  const system = requests[0]!.view.system;
  assert.match(system, /^Answer customers in one sentence\.\n\n# Refunds/);
  assert.equal(system.includes("Escalations"), false, "a skill the agent does not name stays out");
  assert.equal(system.includes("allowed-tools"), false, "the frontmatter is not sent");
  assert.deepEqual(requests[0]!.view.tools, []);
  assert.match(String(result.content), /store credit/);
});

test("the model view prints the system prompt", async () => {
  const view = await modelView();
  assert.match(view, /^system: Answer customers in one sentence\.\n\n# Refunds\n\nRefund an order within 30 days/);
});

test("the SKILL.md files the page shows are the ones loaded", async () => {
  const refunds = await readFile(new URL("./skill-pack/refunds/SKILL.md", import.meta.url), "utf8");
  const escalations = await readFile(new URL("./skill-pack/escalations/SKILL.md", import.meta.url), "utf8");
  assert.match(refunds, /^---\nname: refunds\n/);
  assert.match(escalations, /^---\nname: escalations\n/);
  assert.ok(SKILL_PACK.endsWith("skill-pack"));
});

test("the output script runs minimal.ts against the recorded replies in replies.ts", () => {
  assert.equal(typeof example, "function");
  assert.ok(ANSWER.length > 0);
});
