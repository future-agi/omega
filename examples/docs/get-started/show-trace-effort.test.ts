// show-trace.ts names the reasoning summary and the effort on the "Provider defaults:" line, with where the effort came from, whether it was set
// on the run (`modelSettings.reasoningEffort`), on the agent (`agent({ reasoningEffort })`) or on the provider
// (`createProviderFromModel(..., { reasoningEffort })`). A fake OpenAI endpoint answers; no key or network is used.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { agent, createProviderFromModel, FileTraceSink, runAgent } from "@omega/core";
import { main as showTrace } from "./show-trace.ts";

const completed = {
  id: "r", object: "response", status: "completed", model: "o4-mini",
  output: [{ type: "message", id: "msg", role: "assistant", status: "completed", content: [{ type: "output_text", text: "4", annotations: [] }] }],
  usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
};
const fakeFetch = (async () => new Response([
  { type: "response.created", response: { ...completed, status: "in_progress", output: [] } },
  { type: "response.output_text.delta", item_id: "msg", output_index: 0, content_index: 0, delta: "4" },
  { type: "response.output_item.done", output_index: 0, item: completed.output[0] },
  { type: "response.completed", response: completed }
].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch;

async function defaultsLine(setting: "run" | "agent" | "provider" | "all"): Promise<string | undefined> {
  const lines = await shownLines(setting);
  return lines[lines.findIndex((line) => line.startsWith("model.requested")) + 1]?.trim();
}

async function shownLines(setting: "run" | "agent" | "provider" | "all"): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), "omega-effort-trace-"));
  try {
    const file = join(dir, "trace.json");
    const provider = createProviderFromModel("openai:o4-mini", {
      apiKey: "test-fake-key", fetch: fakeFetch, retry: false, env: {}, ...(setting === "provider" || setting === "all" ? { reasoningEffort: "low" } : {})
    });
    const solver = agent({ name: "Solver", instructions: "Answer briefly.", model: "openai:o4-mini", tools: [], ...(setting === "agent" ? { reasoningEffort: "low" } : setting === "all" ? { reasoningEffort: "medium" } : {}) });
    await runAgent(solver, "What is two plus two?", {
      providers: [provider], trace: new FileTraceSink(file), autoTracing: false,
      ...(setting === "run" ? { run: { modelSettings: { reasoningEffort: "low" } } } : setting === "all" ? { run: { modelSettings: { reasoningEffort: "high" } } } : {})
    });
    const lines: string[] = [];
    const log = console.log;
    console.log = (line: unknown) => { lines.push(String(line)); };
    try { await showTrace(file); } finally { console.log = log; }
    return lines;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const BASE = "Provider defaults: reasoning summary auto, priority tier";

test("show-trace.ts: the Provider defaults line names where the effort came from", async () => {
  assert.equal(await defaultsLine("run"), `${BASE}; effort low (run)`);
  assert.equal(await defaultsLine("agent"), `${BASE}; effort low (agent)`);
  assert.equal(await defaultsLine("provider"), `${BASE}; effort low (provider)`);
  assert.equal(await defaultsLine("all"), `${BASE}; effort high (run; overrides agent medium, provider low)`);
  const lines = (await shownLines("run")).map((line) => line.trim());
  assert.ok(lines.includes("- Reasoning summary: auto. A little more output text. Turn off: providerDefaults: { reasoningSummary: false }"), lines.join("\n"));
});
