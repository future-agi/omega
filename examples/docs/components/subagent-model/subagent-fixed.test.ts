import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { TraceEvent } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./subagent-fixed.ts";

test("fixed routes the researcher's call to the selected provider", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: [] }, main);
  const { output, leadModel, cheapModel, defaultModel } = result;

  assert.deepEqual(requests, []); // Scripted providers need no vendor HTTP.
  assert.deepEqual(output.subagentModel, {
    policy: "fixed", requested: MODELS.openai, effective: MODELS.openai
  });
  assert.deepEqual(output.toolResults[0]?.content, {
    answer: "A waggle dance.", model: MODELS.openai
  });
  assert.deepEqual([leadModel.calls, cheapModel.calls, defaultModel.calls], [2, 1, 0]);
  assert.deepEqual(leadModel.requests[0]?.tools.map((tool) => tool.name), ["research"]);
  assert.equal(cheapModel.requests[0]?.agent.id, "researcher");
  assert.deepEqual(cheapModel.requests[0]?.messages.filter((message) => message.role === "user")
    .map((message) => message.content), ["How do bees share locations?"]);
  const toolMessage = leadModel.requests[1]?.messages.find((message) => message.role === "tool");
  assert.equal(toolMessage?.content, JSON.stringify(output.toolResults[0]?.content));
});

test("the fixed session example writes its run.started model choice to the configured trace file", async (t) => {
  await mkdir(".omega", { recursive: true });
  const dir = await mkdtemp(".omega/subagent-fixed-trace-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "trace.json");
  const env: NodeJS.ProcessEnv = { ...process.env, OMEGA_FI_TRACING: "off", OMEGA_TRACE_FILE: path };
  delete env.OMEGA_TRACE_EXPORT_MODE;
  delete env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
  delete env.OTEL_EXPORTER_OTLP_ENDPOINT;
  const result = spawnSync(process.execPath, ["--import", "tsx", "--import",
    "./examples/docs/_shared/preload.ts", "examples/docs/components/subagent-model/subagent-fixed.ts"
  ], { env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const trace = JSON.parse(await readFile(path, "utf8")) as TraceEvent[];
  const started = trace.find(({ kind, data }) => kind === "run.started" && data.agentId === "lead");
  assert.deepEqual(started?.data.subagentModel, {
    policy: "fixed", requested: MODELS.openai, effective: MODELS.openai
  });
});
