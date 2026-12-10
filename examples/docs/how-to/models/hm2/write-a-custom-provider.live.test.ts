// Write a custom provider, live: the page's command against a real service with the in-house API,
// answered by a real model on a local Ollama server (in-house-over-ollama.ts translates the API).
// The agent's tool call, the answer and the conformance kit's live gates all run on that model.
//
//   OMEGA_DOCS_LIVE=1 node --import tsx --test examples/docs/how-to/models/hm2/write-a-custom-provider.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { OLLAMA_BASE_URL, OLLAMA_MODEL, ollamaSkip, runCommandAsync } from "../../../_shared/live-command.ts";
import { startInHouseOverOllama } from "./in-house-over-ollama.ts";

test("the page's command: the provider runs the agent and the kit on a real model", { skip: await ollamaSkip() }, async () => {
  const key = "live-test-key";
  const service = await startInHouseOverOllama(key, OLLAMA_BASE_URL, OLLAMA_MODEL);
  try {
    const run = await runCommandAsync("node", ["--import", "tsx", "--experimental-loader", "./examples/docs/_shared/workspace-resolve.mjs", "examples/docs/how-to/models/hm2/write-a-custom-provider.ts", service.baseUrl], {
      env: { IN_HOUSE_API_KEY: key }
    });
    assert.equal(run.code, 0, run.stderr);
    assert.match(run.stdout, /^answer: .*(shipped|DHL)/im, "the answer carries the tool's result");
    assert.match(run.stdout, /^kit: \w+, ready: (true|false)$/m);
    assert.ok(service.requests >= 3, `the service answered ${service.requests} requests`);
  } finally {
    await service.close();
  }
});
