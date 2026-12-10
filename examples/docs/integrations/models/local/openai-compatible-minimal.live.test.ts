// integrations/models/openai-compatible, the minimal example: the page's own command on Ollama's REAL
// /v1, run as a reader runs it, with the model as the second argument. The stand-in test
// (../im1/openai-compatible.test.ts) checks every request; this one checks a real model answers.
// The script sets no temperature and no seed, so the words vary; it checks only that Lisbon is named.
//
//   ollama pull qwen2.5:0.5b
//   OMEGA_LIVE_OLLAMA=1 node --import tsx --import ./examples/docs/_shared/preload.ts \
//     --test examples/docs/integrations/models/local/openai-compatible-minimal.live.test.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { OLLAMA_MODEL, OLLAMA_ROOT, REPO, ollamaSkip } from "./live-ollama.ts";

const skip = await ollamaSkip([OLLAMA_MODEL]);

test(`im1/openai-compatible.ts answers on Ollama's /v1 (${OLLAMA_MODEL})`, { skip, timeout: 300_000 }, () => {
  const run = spawnSync(
    process.execPath,
    ["--import", "tsx", "examples/docs/integrations/models/im1/openai-compatible.ts", `${OLLAMA_ROOT}/v1`, OLLAMA_MODEL],
    { cwd: REPO, encoding: "utf8", timeout: 240_000 }
  );
  console.log(run.stdout.trimEnd());
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /Lisbon/);
});
