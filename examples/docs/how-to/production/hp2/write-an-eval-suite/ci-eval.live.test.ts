// Write an eval suite, live: the page's ci-eval.sh, run with bash in a copy of the project, with the
// three OMEGA_MODEL_* variables pointed at a real model on a local Ollama server (OpenAI-compatible
// /v1, no key, no cost). The suite's verdict is whatever the real model earns.
//
//   OMEGA_DOCS_LIVE=1 node --import tsx --test examples/docs/how-to/production/hp2/write-an-eval-suite/ci-eval.live.test.ts
//
// OMEGA_DOCS_LIVE_OLLAMA picks the model (default qwen2.5:3b); OMEGA_DOCS_LIVE_GATEWAY=vertex with
// OMEGA_VERTEX_CREDS runs it on Gemini 3.5 Flash through Vertex AI instead.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { gatewayEnv } from "../../../../_shared/live-command.ts";
import { liveLog } from "../../../../_shared/live-model.ts";
import { scratchProject } from "../support/omega-cli.ts";

const gateway = await gatewayEnv();

test("ci-eval.sh runs the suite on a real model and exits with its verdict", { skip: "skip" in gateway ? gateway.skip : undefined }, async (t) => {
  if ("skip" in gateway) return;
  const project = scratchProject(fileURLToPath(new URL("./project/", import.meta.url)));
  t.after(() => project.remove());
  const run = await project.bash("bash ci-eval.sh", gateway.env);
  liveLog(`model: ${gateway.label}`);
  liveLog(run.stdout.trim());
  liveLog(`(exit ${run.exit})`);
  assert.match(run.stdout, /^Result: (passed|failed) \(\d+\/\d+ cases/m);
  assert.equal(run.exit, /^Result: passed/m.test(run.stdout) ? 0 : 1);
});
