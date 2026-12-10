// @router -> branch edges: the triage answer "urgent" takes the escalate branch; any other answer takes
// the fallback. Only the chosen branch's tool runs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./router.ts";

const MODEL = "openai:gpt-4o-mini";

test("the router's answer picks the branch", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const exchanges = [
    replyExchange(MODEL, { id: "01", text: "urgent" }, { userIncludes: ["Checkout is down"] }),
    replyExchange(MODEL, { id: "02", text: "normal" }, { userIncludes: ["Typo on the pricing page."] })
  ];
  const { result: runs } = await withReplay({ exchanges }, main);

  assert.deepEqual(runs.map((run) => run.status), ["succeeded", "succeeded"]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["Checkout is down for every customer. -> urgent"],
    ["Typo on the pricing page. -> normal"]
  ]);
  const escalated = runs[0]!.steps.find((step) => step.nodeId === "urgent")!;
  assert.deepEqual((escalated.output as { content: unknown }).content, { paged: "on-call", ticket: "Checkout is down for every customer." });
  assert.equal(runs[1]!.steps.some((step) => step.nodeId === "urgent"), false, "the other branch never ran");
});
