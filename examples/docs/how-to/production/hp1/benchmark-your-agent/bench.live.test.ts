// Benchmark your agent, live. The first test runs the page's OpenAI command (needs OPENAI_API_KEY;
// it bills your account). The second runs the page's bench() on the smoke tasks twice: the parrot
// floor, and the page's agent with a real model, then compares their pass rates.
//
//   OMEGA_DOCS_LIVE=1 OPENAI_API_KEY=... OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --experimental-loader ./examples/docs/_shared/workspace-resolve.mjs --test \
//     examples/docs/how-to/production/hp1/benchmark-your-agent/bench.live.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { test } from "node:test";
import type { AgentRunner } from "@omega/agent-harness";
import { runAgent, tool } from "@omega/core";
import { keySkip, runCommand } from "../../../../_shared/live-command.ts";
import { liveLog, liveModel, liveText } from "../../../../_shared/live-model.ts";
import { bench, parrot } from "./bench.ts";

test("the page's command on OpenAI benchmarks the agent against the floor", { skip: keySkip("OPENAI_API_KEY") }, () => {
  const run = runCommand("node", ["--import", "tsx", "--experimental-loader", "./examples/docs/_shared/workspace-resolve.mjs", "examples/docs/how-to/production/hp1/benchmark-your-agent/bench.ts"]);
  // The script exits 1 unless the agent beats the parrot floor.
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /^my-agent: \d+\/7 passed/m);
  assert.match(run.stdout, /^pass rate [\d.]+%, floor [\d.]+%$/m);
});

const live = liveModel();

test("the page's agent on a real model beats the parrot floor", { skip: live.skip }, async () => {
  const realAgent: AgentRunner = async (task) => {
    const startedAtMs = Date.now();
    const workdir = task.workdir!;
    for (const file of task.seedFiles ?? []) writeFileSync(join(workdir, file.path), file.contents);
    const readFile = tool({
      name: "read_file", description: "Read a text file from the task workspace.", inputSchema: { path: "string" }, annotations: { readOnly: true },
      execute: ({ path }: { path: string }) => {
        const full = resolve(workdir, path);
        if (relative(workdir, full).startsWith("..")) throw new Error(`${path} is outside the task workspace`);
        return { path, contents: readFileSync(full, "utf8") };
      }
    });
    const run = await runAgent({ name: "Bench agent", instructions: "Do the task. Read files with read_file. Reply with only the answer.", model: live.id!, tools: [readFile] }, task.goal, { providers: [live.provider!] });
    return {
      taskId: task.taskId, status: "completed", output: liveText(run.content),
      turns: run.messages.filter((m) => m.role === "assistant").length, toolCalls: run.toolResults.length,
      toolsUsed: [...new Set(run.toolResults.map((c) => c.name))], toolFailures: run.toolResults.filter((c) => !c.ok).length,
      artifacts: [], startedAtMs, endedAtMs: Date.now()
    };
  };
  const root = mkdtempSync(join(tmpdir(), "omega-bench-"));
  const floor = await bench("parrot", parrot, root);
  const mine = await bench("my-agent", realAgent, root);
  liveLog(`model: ${live.label}`);
  for (const [name, { run }] of [["parrot", floor], ["my-agent", mine]] as const) {
    const passed = run.attempts.filter((a) => a.score.pass);
    liveLog(`${name}: ${passed.length}/${run.attempts.length} passed  ${passed.map((a) => a.taskId).join(" ")}`);
  }
  assert.ok((mine.scored.rollup.passRate ?? 0) > (floor.scored.rollup.passRate ?? 0));
});
