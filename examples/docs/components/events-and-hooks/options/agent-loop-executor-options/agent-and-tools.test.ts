// buildTools, dynamicTools and toolPolicy decide the tools; the spec's allowedTools narrows them
// after the policy; buildAgentSpec receives the result; completionInstructions ends the system prompt.
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { test } from "node:test";
import { createProviderFromModel, tool, type ModelProvider } from "@omega/core";
import { createAgentLoopExecutor, defaultBuildAgentSpec } from "@omega/core/harness-os-managed-agents";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { managedTaskContext } from "../../managed-task-fixture.ts";
import { main } from "./agent-and-tools-no-key.ts";
import "./agent-and-tools.ts";

test("the policy drops the writer, the dynamic tool is added, the instructions end with the contract", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "tools offered: lookup_order, account_report",
    'account_report returned: {"accountId":"account-1","openOrders":2}',
    "answer: You have 2 open orders. Reply with an order id to track one.",
    'system prompt: "Answer order questions.\\n\\nEnd with one sentence the customer can act on."'
  ]);
});

const named = (name: string, marker: string) =>
  tool({ name, description: name, inputSchema: { type: "object", properties: {} }, annotations: { readOnly: true }, execute: () => ({ marker }) });

async function offered(spec: Record<string, unknown>, options: Record<string, unknown>) {
  const ctx = await managedTaskContext("Hello", spec);
  let names: readonly string[] = [];
  const seen: { provider?: ModelProvider; narrate?: unknown } = {};
  try {
    const executor = () => createAgentLoopExecutor({
      provider: createProviderFromModel("openai:gpt-4o-mini"),
      buildTools: (provider, _spec, _context, _nested, narrate) => {
        seen.provider = provider;
        seen.narrate = narrate;
        return [named("lookup_order", "built"), named("account_report", "built")];
      },
      buildAgentSpec: (managed, provider, toolNames) => {
        names = toolNames;
        return defaultBuildAgentSpec(managed, provider, toolNames);
      },
      ...options
    });
    await withReplay({ exchanges: [replyExchange(MODELS.openai, { text: "Hi." })] }, () => executor().executeTask(ctx));
    return { names, seen };
  } finally {
    await rm(ctx.workspace.rootDir, { recursive: true, force: true });
  }
}

test("allowedTools narrows the tools after toolPolicy; a dynamic tool never replaces a built one", async () => {
  assert.deepEqual((await offered({ allowedTools: ["account_report"] }, {})).names, ["account_report"]);
  const { names } = await offered({}, { dynamicTools: () => [named("lookup_order", "dynamic"), named("extra", "dynamic")] });
  assert.deepEqual(names, ["lookup_order", "account_report", "extra"]);
});

test("buildTools gets the drive's provider, and a narration emitter only with observations", async () => {
  const plain = await offered({}, {});
  assert.equal(plain.seen.provider?.id, "openai:gpt-4o-mini");
  assert.equal(plain.seen.narrate, undefined);
  const observed = await offered({}, { observations: { sink: { record: () => {} } } });
  assert.equal(typeof observed.seen.narrate, "function");
});
