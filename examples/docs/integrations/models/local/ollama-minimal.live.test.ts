// integrations/models/ollama, the minimal example: the page's own command on a REAL `ollama serve`,
// run as a reader runs it, with the model as the second argument. The stand-in test
// (../im3/ollama.test.ts) checks every request; this one checks that a real 3B model calls the tool.
// The answer's words vary, so it checks the shape: the delivery date only the tool knows, which
// the model writes as 2026-09-26 or spelled out ("September 26, 2026" in one integrator run).
// The model is pinned to the page's qwen2.5:3b; OMEGA_TEST_OLLAMA_MODEL does not apply here
// (qwen2.5:0.5b answered without calling the tool in three runs out of three).
//
//   ollama pull qwen2.5:3b
//   OMEGA_LIVE_OLLAMA=1 node --import tsx --import ./examples/docs/_shared/preload.ts \
//     --test examples/docs/integrations/models/local/ollama-minimal.live.test.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { OLLAMA_ROOT, REPO, ollamaSkip } from "./live-ollama.ts";

const MODEL = "qwen2.5:3b";
const skip = await ollamaSkip([MODEL]);

/** True when an `answer:` line names 2026-09-26, the delivery date only get_order_status returns. */
export function answerNamesToolDate(stdout: string): boolean {
  return /^answer: .*(2026-09-26|Sep(?:t(?:ember)?)?\.? 26(?:th)?,? 2026|26(?:th)? Sep(?:t(?:ember)?)?\.?,? 2026)/im.test(stdout);
}

test("the date check accepts the tool's date however the model writes it, and nothing else", () => {
  for (const line of [
    "answer: Order A-1001 is in shipment status and is expected to arrive by 2026-09-26.",
    "answer: Order A-1001 is in shipment status with an expected delivery date of September 26, 2026.",
    "answer: It should arrive on 26 September 2026."
  ]) assert.equal(answerNamesToolDate(line), true, line);
  for (const line of [
    "answer: Order A-1001 is in shipment status with an expected delivery date of September 25, 2026.",
    "answer: Order A-1001 ships soon.",
    "note: 2026-09-26"
  ]) assert.equal(answerNamesToolDate(line), false, line);
});

test(`im3/ollama.ts calls the tool on a real Ollama (${MODEL})`, { skip, timeout: 300_000 }, () => {
  const run = spawnSync(
    process.execPath,
    ["--import", "tsx", "examples/docs/integrations/models/im3/ollama.ts", OLLAMA_ROOT, MODEL],
    { cwd: REPO, encoding: "utf8", timeout: 240_000 }
  );
  console.log(run.stdout.trimEnd());
  assert.equal(run.status, 0, run.stderr);
  assert.ok(answerNamesToolDate(run.stdout), "the answer names the date only get_order_status returns");
});
