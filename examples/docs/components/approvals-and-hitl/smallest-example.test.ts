// The Approvals page's smallest example: the handler is asked once per call, the refused call never
// runs, and the model reads the refusal and its reason.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryTraceSink, runAgent } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { RECORDED } from "./smallest-example-output.ts";
import { changePolicy, deploy, main } from "./smallest-example.ts";

test("staging runs, prod is refused before its body runs, and the model reads why", async (t) => {
  t.mock.method(console, "log", () => {});
  const ran: string[] = [];
  const original = deploy.execute;
  t.mock.method(deploy, "execute", (input: { version: string; environment: string }, context: never) => {
    ran.push(input.environment);
    return original(input, context);
  });
  const { result, requests } = await withReplay({ exchanges: RECORDED }, main);

  assert.deepEqual(ran, ["staging"]);
  assert.deepEqual(result.toolResults[1]!.content, { approval: "rejected", reason: "Prod is frozen until Thursday." });
  assert.deepEqual(result.toolResults[1]!.metadata?.approval, { required: true, approved: false, reviewerId: "change-policy" });
  assert.equal(
    requests[1]!.view.toolResults[1]!.output,
    '{"approval":"rejected","reason":"Prod is frozen until Thursday."}'
  );
});

test("the output script prints both results and the answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await withReplay({ exchanges: RECORDED }, main);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ['deploy {"version":"2.4.0","environment":"staging","deployed":true}'],
    ['deploy {"approval":"rejected","reason":"Prod is frozen until Thursday."}'],
    ["answer: 2.4.0 is on staging. Prod was not deployed: prod is frozen until Thursday."]
  ]);
});

test("each call is traced as requested (argument keys only) and resolved (the decision)", async () => {
  const trace = new InMemoryTraceSink();
  await withReplay({ exchanges: RECORDED }, () =>
    runAgent(
      { name: "Release bot", instructions: "Deploy.", model: "openai:gpt-4o-mini", tools: [deploy] },
      "Deploy 2.4.0 to staging and to prod.",
      { approveTool: changePolicy, trace }
    )
  );
  const requested = trace.events.filter((event) => event.kind === "tool.approval.requested");
  const resolved = trace.events.filter((event) => event.kind === "tool.approval.resolved");
  assert.equal(requested.length, 2);
  assert.deepEqual(requested[1]!.data.argumentKeys, ["version", "environment"]);
  assert.equal("arguments" in requested[1]!.data, false, "argument values are not traced");
  assert.equal(requested[1]!.data.reason, "Deploys change what customers run.");
  assert.deepEqual(
    resolved.map((event) => [event.data.approved, event.data.reviewerId]),
    [[true, "change-policy"], [false, "change-policy"]]
  );
});
