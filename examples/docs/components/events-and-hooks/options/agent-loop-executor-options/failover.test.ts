// fallbackProviders: a hard failure (here HTTP 503) moves the same call to the next provider, with
// no retry on the first; after three in a row its breaker opens and deviceRegistry shows it down.
// A request error (HTTP 400) fails over nowhere.
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { test } from "node:test";
import { createProviderFromModel } from "@omega/core";
import { createAgentLoopExecutor } from "@omega/core/harness-os-managed-agents";
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayExchange, vendorEndpoint, withReplay } from "@omega/core/testing";
import { managedTaskContext } from "../../managed-task-fixture.ts";
import { main } from "./failover-no-key.ts";
import "./failover.ts";

test("each call fails over, and the primary's device goes down", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { requests } = await main();
  assert.equal(requests.filter((request) => request.url.includes("openai")).length, 3, "no retry on the failing provider");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "failover: openai:gpt-4o-mini -> anthropic:claude-sonnet-4-6 (breaker closed)",
    "failover: openai:gpt-4o-mini -> anthropic:claude-sonnet-4-6 (breaker closed)",
    "failover: openai:gpt-4o-mini -> anthropic:claude-sonnet-4-6 (breaker open)",
    'outcome: completed, "Order A-1042 is packed."',
    "device openai:gpt-4o-mini: down",
    "device anthropic:claude-sonnet-4-6: up"
  ]);
});

const failing = (status: number): ReplayExchange => ({
  request: { method: "POST", url: vendorEndpoint(MODELS.openai).url },
  response: { status, json: { error: { message: `status ${status}`, type: "error" } } }
});

async function run(status: number, fallback: boolean) {
  const ctx = await managedTaskContext("Is order A-1042 ready?");
  try {
    const executor = () => createAgentLoopExecutor({
      provider: createProviderFromModel("openai:gpt-4o-mini"),
      ...(fallback ? { fallbackProviders: [createProviderFromModel("anthropic:claude-sonnet-4-6")] } : {}),
      buildTools: () => []
    });
    return (await withReplay({ exchanges: [failing(status)] }, () => executor().executeTask(ctx))).result;
  } finally {
    await rm(ctx.workspace.rootDir, { recursive: true, force: true });
  }
}

test("without fallbackProviders a hard failure fails the task; a 400 never fails over", async () => {
  const alone = await run(503, false);
  assert.equal(alone.kind, "failed");
  assert.equal(alone.result.failureCode, "executor_failed");
  const badRequest = await run(400, true);
  assert.equal(badRequest.kind, "failed", "the fallback was never called");
});
