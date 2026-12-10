// Fan out research, live: the page's research workflow, unchanged, on a real model. The workflow's
// agents name openai:gpt-4o-mini, so the real model is registered under that id; the answers come
// from Gemini 3.5 Flash on Vertex AI (or the Ollama model OMEGA_DOCS_LIVE_OLLAMA names).
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --test examples/docs/how-to/multi-agent/hma1/fan-out-research.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { createOmega } from "@omega/core";
import { aliasProvider } from "../../../_shared/live-command.ts";
import { liveLog, liveModel } from "../../../_shared/live-model.ts";
import { research } from "./fan-out-research.ts";

const live = liveModel();

test("both researchers run in one superstep on a real model, then the brief is compiled", { skip: live.skip }, async () => {
  const app = createOmega({ providers: [aliasProvider(live.provider!, "openai:gpt-4o-mini")] });
  const run = await app.runWorkflow(research, "Should our job queue move from Redis to SQLite?");
  const rounds: string[][] = [];
  for (const step of run.steps) (rounds[step.superstep] ??= []).push(step.nodeId);
  liveLog(`model: ${live.label}`);
  rounds.forEach((nodes, index) => liveLog(`superstep ${index}: ${nodes.join(", ")}`));
  liveLog(`status: ${run.status}`);
  liveLog((typeof run.output === "string" ? run.output : JSON.stringify(run.output)).slice(0, 400));
  assert.equal(run.status, "succeeded");
  assert.ok(rounds.some((nodes) => nodes.length >= 2), "two researchers shared a superstep");
});
