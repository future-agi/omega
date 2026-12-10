// What model, provider, apiKey and env decide about the benchmark agent's model.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../../_shared/models.ts";
import { standInModel } from "../stand-in-model.ts";
import { main, refusals } from "./model.ts";

test("model is a spec string; provider replaces it; apiKey and env supply the key", async () => {
  const provider = standInModel([{ content: "PONG" }]);
  const { offline, fromEnv, explicitKey, injected } = main(provider, { OPENAI_API_KEY: "placeholder" }, "placeholder");
  // The handle's modelId is the provider's id, which for a spec is the spec itself.
  assert.equal(offline.modelId, "echo");
  assert.equal(fromEnv.modelId, MODELS.openai);
  assert.equal(explicitKey.modelId, MODELS.openai);
  // An injected provider wins over model: the spec is never resolved, so no key is needed.
  assert.equal(injected.modelId, "local-model");
  const result = await injected.runTask({ taskId: "ping", goal: "Say PONG." });
  assert.deepEqual([result.status, result.output, provider.requests.length], ["completed", "PONG", 1]);
});

test("a spec whose key or credentials cannot be found fails when the agent is created", () => {
  const { noKey, defaultModel, badSpec } = refusals();
  assert.match(noKey, /^Model spec "openai:gpt-4o-mini" needs OPENAI_API_KEY set \(or pass an explicit API key\)/);
  // With no model, the default is Vertex AI, which needs a service-account file.
  assert.match(defaultModel, /^No Vertex service-account file configured/);
  assert.match(badSpec, /^Model spec must be "echo" or "vendor:model"/);
});
