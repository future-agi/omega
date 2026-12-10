// Simulate conversations, live: the page's simulate.sh, run with bash in a copy of the project, with
// the three OMEGA_MODEL_* variables pointed at a real model on a local Ollama server (no key, no cost).
// Every turn is played against the real model and judged. A small local model's verdict varies
// between runs (see the page's Source note); the test checks the run ends the way a CI step reads it.
//
//   OMEGA_DOCS_LIVE=1 node --import tsx --test examples/docs/how-to/production/hp2/simulate-conversations/simulate.live.test.ts
// OMEGA_DOCS_LIVE_GATEWAY=vertex with OMEGA_VERTEX_CREDS runs it on Gemini 3.5 Flash through Vertex AI.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { gatewayEnv } from "../../../../_shared/live-command.ts";
import { liveLog } from "../../../../_shared/live-model.ts";
import { scratchProject } from "../support/omega-cli.ts";

const gateway = await gatewayEnv();

test("simulate.sh plays every turn on a real model and exits with the verdict", { skip: "skip" in gateway ? gateway.skip : undefined }, async (t) => {
  if ("skip" in gateway) return;
  const project = scratchProject(fileURLToPath(new URL("./project/", import.meta.url)));
  t.after(() => project.remove());
  const run = await project.bash("bash simulate.sh", gateway.env);
  liveLog(`model: ${gateway.label}`);
  liveLog(run.stdout.trim());
  if (run.stderr.trim() !== "") liveLog(run.stderr.trim());
  liveLog(`(exit ${run.exit})`);
  // Every played turn ends in a verdict on stdout: exit 0 when all pass, exit 1 when one fails. A turn
  // whose model reply is empty stops the whole run instead: exit 1, the runtime's error on stderr and
  // no verdict. Both exits 1 fail a CI job, as the page says; anything else (a crash, a missing
  // binary, an unreachable model) fails this test.
  const verdict = /^Result: (passed|failed) \(\d+\/\d+ turns, score \d\.\d{3}\)$/m.exec(run.stdout)?.[1];
  const emptyReply = /The model returned no user-visible content during turn \d+\./.test(run.stderr);
  const outcome = `exit ${run.exit}\n${run.stdout}\n${run.stderr}`;
  if (run.exit === 0) assert.equal(verdict, "passed", outcome);
  else assert.ok(run.exit === 1 && (verdict === "failed" || (verdict === undefined && emptyReply)), outcome);
});
