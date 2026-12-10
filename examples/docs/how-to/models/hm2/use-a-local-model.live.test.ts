// Use a local model, live: the page's own commands against a real Ollama server on this machine.
// It pulls the model, lists the server's models, and runs use-a-local-model.ts exactly as the page
// shows, so the answer comes from a real local model calling the real tool. No key, no cost.
//
//   OMEGA_DOCS_LIVE=1 node --import tsx --test examples/docs/how-to/models/hm2/use-a-local-model.live.test.ts
//
// OMEGA_DOCS_LIVE_OLLAMA picks another model (default qwen2.5:3b); OLLAMA_HOST another server.
import assert from "node:assert/strict";
import { test } from "node:test";
import { OLLAMA_BASE_URL, OLLAMA_MODEL, liveSkip, ollamaSkip, runCommand } from "../../../_shared/live-command.ts";

const skip = liveSkip();

test("ollama pull, then the server lists the model under the name the page passes", { skip }, () => {
  const pull = runCommand("ollama", ["pull", OLLAMA_MODEL]);
  assert.equal(pull.code, 0, pull.stderr);
  const list = runCommand("curl", ["-s", `${OLLAMA_BASE_URL}/models`]);
  assert.equal(list.code, 0);
  const ids = (JSON.parse(list.stdout) as { data: { id: string }[] }).data.map((entry) => entry.id);
  assert.ok(ids.includes(OLLAMA_MODEL), `listed: ${ids.join(", ")}`);
});

test("the page's command: a real local model calls get_order_status and answers from it", { skip: skip ?? (await ollamaSkip()) }, () => {
  const run = runCommand("node", ["--import", "tsx", "examples/docs/how-to/models/hm2/use-a-local-model.ts", OLLAMA_BASE_URL, OLLAMA_MODEL]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /^answer: /);
  assert.match(run.stdout, /ship/i, "the answer carries the tool's status");
  assert.match(run.stdout, /2026-09-26|September 26|26 September/i, "the answer carries the tool's date");
});
