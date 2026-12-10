// Optimize a prompt or workflow, live: the page's `omega optimize` command in a copy of the project,
// with the three OMEGA_MODEL_* variables pointed at a real model on a local Ollama server (no key,
// no cost). Every candidate runs every case on the real model.
//
//   OMEGA_DOCS_LIVE=1 node --import tsx --test examples/docs/how-to/production/hp1/optimize-a-prompt-or-workflow/optimize.live.test.ts
// OMEGA_DOCS_LIVE_GATEWAY=vertex with OMEGA_VERTEX_CREDS runs it on Gemini 3.5 Flash through Vertex AI.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { gatewayEnv } from "../../../../_shared/live-command.ts";
import { liveLog } from "../../../../_shared/live-model.ts";
import { scratchProject } from "../../hp2/support/omega-cli.ts";

const gateway = await gatewayEnv();

test("omega optimize scores every candidate on a real model", { skip: "skip" in gateway ? gateway.skip : undefined }, async (t) => {
  if ("skip" in gateway) return;
  const project = scratchProject(fileURLToPath(new URL("./project/", import.meta.url)));
  t.after(() => project.remove());
  const run = await project.omega(
    ["optimize", "--plan", "omega.optimize.json", "--selected-out", "selected.agent.json", "--provider", "chat-completions", "--provider-id", "openai:gpt-4o-mini"],
    gateway.env
  );
  liveLog(`model: ${gateway.label}`);
  liveLog(run.stdout.trim());
  liveLog(`(exit ${run.exit})`);
  assert.ok(run.exit === 0 || run.exit === 1, run.stderr);
  if (run.exit === 0) assert.ok(existsSync(join(project.dir, "selected.agent.json")));
});
