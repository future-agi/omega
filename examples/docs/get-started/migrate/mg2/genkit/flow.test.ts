// defineFlow -> defineWorkflow: the template fills the prompt from the run input, only the agent step
// calls a model, and the output step returns the flow's { menuItem } shape.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./flow.ts";

test("the workflow runs input -> suggest -> final and returns { menuItem }", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  process.env.GEMINI_API_KEY = "placeholder-key";
  t.after(() => {
    delete process.env.GEMINI_API_KEY;
  });
  const exchanges = [
    replyExchange("google:gemini-3.5-flash", { id: "01", text: "Captain's Kraken Calamari" }, {
      userIncludes: ["Invent a menu item for a pirate themed restaurant."],
      tools: []
    })
  ];
  const { result: run, requests } = await withReplay({ exchanges }, main);

  assert.equal(requests.length, 1);
  assert.equal(run.status, "succeeded");
  assert.deepEqual(run.steps.map((step) => step.nodeId), ["input", "suggest", "final"]);
  assert.deepEqual(run.output, { menuItem: "Captain's Kraken Calamari" });
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ['succeeded: {"menuItem":"Captain\'s Kraken Calamari"}']
  ]);
});
