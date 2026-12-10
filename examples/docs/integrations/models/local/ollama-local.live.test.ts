// integrations/models/ollama, "Run it on your machine": ollama-local.ts on a REAL `ollama serve`,
// the command the page shows. The stand-in test (ollama-local.test.ts) checks every request; this one
// checks the script's four steps work against the real server. Small models vary their words, so it
// checks the shape of each line, as the page tells the reader to.
//
//   ollama pull qwen2.5:0.5b
//   OMEGA_LIVE_OLLAMA=1 node --import tsx --import ./examples/docs/_shared/preload.ts \
//     --test examples/docs/integrations/models/local/ollama-local.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { OLLAMA_MODEL, OLLAMA_ROOT, ollamaSkip } from "./live-ollama.ts";
import { main } from "./ollama-local.ts";

const skip = await ollamaSkip([OLLAMA_MODEL]);

test(`ollama-local.ts runs its four steps on a real Ollama (${OLLAMA_MODEL})`, { skip, timeout: 300_000 }, async () => {
  const { lines, calls, deltas, value } = await main(OLLAMA_ROOT, OLLAMA_MODEL);
  assert.match(lines[0]!, /^chat: .*Lisbon/);
  assert.equal(lines[1], 'tool calls: get_order_status {"orderId":"A-1001"}');
  assert.equal(calls.length, 1);
  assert.match(lines[2]!, /^tool answer: .*A-1001/);
  assert.ok(deltas > 1, "the answer arrived in more than one piece");
  assert.deepEqual(value, { city: "Lisbon", country: "Portugal" });
  assert.match(lines[5]!, /^usage \(structured call\): \d+ input, \d+ output tokens$/);
});
