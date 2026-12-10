// integrations/models/bring-your-own-provider, "Certify a real server": the built `omega model
// conformance chat-completions-compatible` CLI against a REAL Ollama /v1, the command the page shows.
// packages/model-chat-provider/src/conformance-ollama.live.test.ts runs the same kit from code; this
// one runs the reader's command and checks the lines the page explains.
//
//   ollama pull qwen2.5:0.5b && pnpm build
//   OMEGA_LIVE_OLLAMA=1 node --import tsx --import ./examples/docs/_shared/preload.ts \
//     --test examples/docs/integrations/models/local/conformance-cli.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { OLLAMA_MODEL, OLLAMA_ROOT, ollamaSkip, omega } from "./live-ollama.ts";

const skip = await ollamaSkip([OLLAMA_MODEL]);

test(`omega model conformance certifies Ollama's /v1 (${OLLAMA_MODEL})`, { skip, timeout: 300_000 }, () => {
  const run = omega(["model", "conformance", "chat-completions-compatible", "--base-url", `${OLLAMA_ROOT}/v1`, "--model", OLLAMA_MODEL]);
  console.log(run.stdout.trimEnd());
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^model provider conformance: passed$/m);
  assert.match(run.stdout, /^provider: gateway$/m);
  assert.match(run.stdout, /^ready: yes$/m);
  assert.match(run.stdout, /^gates: 5\/5 failed=0 warning=0$/m);
  assert.match(run.stdout, /^challenge: mpsc_[0-9a-f]+ passed$/m);
});
