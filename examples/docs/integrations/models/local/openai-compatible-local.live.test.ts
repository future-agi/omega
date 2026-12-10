// integrations/models/openai-compatible: openai-compatible-local.ts on REAL servers, the commands the
// page shows. The stand-in test (openai-compatible-local.test.ts) checks every request; this one
// checks the four steps against Ollama's own /v1 and, when one is running, a LiteLLM proxy in front of
// it. Small models vary their words, so it checks the shape of each line.
//
//   ollama pull qwen2.5:0.5b
//   OMEGA_LIVE_OLLAMA=1 node --import tsx --import ./examples/docs/_shared/preload.ts \
//     --test examples/docs/integrations/models/local/openai-compatible-local.live.test.ts
//
// The LiteLLM half also needs the proxy from the page (docker run ... ghcr.io/berriai/litellm:v1.103.3)
// and OMEGA_TEST_LITELLM_URL=http://127.0.0.1:54000/v1 (key: LOCAL_API_KEY, default sk-local-test).
import assert from "node:assert/strict";
import { test } from "node:test";
import { OLLAMA_MODEL, OLLAMA_ROOT, ollamaSkip } from "./live-ollama.ts";
import { main } from "./openai-compatible-local.ts";

const skip = await ollamaSkip([OLLAMA_MODEL]);
const LITELLM = process.env.OMEGA_TEST_LITELLM_URL;

function checkLines(result: Awaited<ReturnType<typeof main>>) {
  const { lines, calls, deltas, value } = result;
  assert.match(lines[0]!, /^chat: .*Lisbon/);
  assert.equal(lines[1], 'tool calls: get_order_status {"orderId":"A-1001"}');
  assert.equal(calls.length, 1);
  assert.match(lines[2]!, /^tool answer: .*A-1001/);
  assert.ok(deltas > 1, "the answer arrived in more than one piece");
  assert.deepEqual(value, { city: "Lisbon", country: "Portugal" });
}

test(`openai-compatible-local.ts on Ollama's /v1 (${OLLAMA_MODEL})`, { skip, timeout: 300_000 }, async () => {
  checkLines(await main(`${OLLAMA_ROOT}/v1`, OLLAMA_MODEL));
});

test("openai-compatible-local.ts through a LiteLLM proxy (alias local-chat)", {
  skip: skip || (LITELLM === undefined && "set OMEGA_TEST_LITELLM_URL to the proxy's /v1"),
  timeout: 300_000
}, async () => {
  checkLines(await main(LITELLM, "local-chat", process.env.LOCAL_API_KEY ?? "sk-local-test"));
});
