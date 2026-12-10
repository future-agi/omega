// The `omega eval` transcript: echo checks the plumbing (and fails the status case), a real-shaped
// endpoint passes both cases, and a spec whose model has no provider stops before any case runs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./cli-eval.ts";

test("exit codes, the regression file, and the provider the spec's model must match", async () => {
  const { lines, regressions, models } = await main();
  const at = (command: string) => lines.indexOf(`$ omega ${command}`);

  const echo = at("eval --spec omega.agent.json --suite omega.eval.json --regression-out regressions.eval.json");
  assert.equal(lines[echo + 1]!.split("\n")[4], "Result: failed (1/2 cases, score 0.750)");
  assert.match(lines[echo + 1]!, /Regression suite: regressions\.eval\.json \(1 failed case\)/);
  assert.equal(lines[echo + 2], "(exit 1)");
  assert.deepEqual(regressions.cases.map((c) => c.id), ["order-desk-gives-status"]);

  const chat = at("eval --spec chat.agent.json --suite omega.eval.json --provider chat-completions --provider-id local-llama --model openai/gpt-oss-120b");
  assert.match(lines[chat + 1]!, /Provider: chat-completions \(model openai\/gpt-oss-120b, provider id local-llama\)/);
  assert.match(lines[chat + 1]!, /Result: passed \(2\/2 cases, score 1\.000\)/);
  assert.equal(lines[chat + 2], "(exit 0)");
  assert.deepEqual(models, ["openai/gpt-oss-120b", "openai/gpt-oss-120b"], "--model is the name sent to the endpoint");

  const blocked = at("eval --spec chat.agent.json --suite omega.eval.json");
  assert.equal(lines[blocked + 1], "Agent contract blocked:\n$.model: No provider is registered for model 'local-llama'. Register a provider matching the agent's model id: providers: [model] for createOmega/runAgent, or registry.register(model) on a ProviderRegistry for createAgentContract/OmegaRuntime. runAgent's providerFromModel is consulted only for vendor:model ids when no providers are given.");
  assert.equal(lines[blocked + 2], "(exit 1)");
});
