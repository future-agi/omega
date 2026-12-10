// The completion check refutes a claim the world does not back, the agent repairs it, and only the
// answer after the deploy is accepted. Without the organ, the false claim is the answer.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent, tool } from "@omega/core";
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { DEPLOY_ANSWER, DEPLOY_CLAIM, SMALLEST } from "./replies.ts";
import { main as output } from "./smallest-example-output.ts";
import { main } from "./smallest-example.ts";

delete process.env.OMEGA_LIVE_MODEL;

test("the check refutes the claim, the agent deploys, and the check passes", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await output();
  assert.deepEqual(log.mock.calls.map((c) => c.arguments[0]), [
    "live:   billing@2.4.1",
    `answer: ${DEPLOY_ANSWER}`,
    "check:  verified"
  ]);
  assert.equal(result.content, DEPLOY_ANSWER);
  assert.equal(requests.length, 3);
  // The refuted claim never reaches the caller; the model reads why it was refuted.
  const second = requests[1]!.view.messages.map((m) => m.text).join("\n");
  assert.ok(second.includes(DEPLOY_CLAIM));
  assert.ok(second.includes("billing@2.4.1 is not live."));
  assert.deepEqual(result.toolResults.map((r) => r.name), ["deploy"]);
});

test("the example runs on any recorded vendor id it is given", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: SMALLEST }, () => main(MODELS.openai));
  assert.equal((result.metadata?.adversarialVerification as { status: string }).status, "verified");
});

test("without the organ, the run ends on the unbacked claim", async () => {
  const deploy = tool({
    name: "deploy",
    description: "Deploy one version of a service.",
    inputSchema: { service: "string", version: "string" },
    execute: () => ({ deployed: true })
  });
  const { result } = await withReplay(
    { exchanges: [replyExchange(MODELS.openai, { id: "01", text: DEPLOY_CLAIM })] },
    () =>
      runAgent(
        { name: "Release", instructions: "Deploy, then confirm.", model: MODELS.openai, tools: [deploy] },
        "Deploy billing 2.4.1."
      )
  );
  assert.equal(result.content, DEPLOY_CLAIM);
  assert.equal(result.toolResults.length, 0);
});
