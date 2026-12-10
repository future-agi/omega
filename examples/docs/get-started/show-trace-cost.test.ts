// show-trace.ts prints, under the Provider defaults line, one line per default with what it costs, as the
// model.requested event records it from the docs' billed-defaults table. A fake OpenAI endpoint answers; no key or
// network is used.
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

test("show-trace.ts: each default's line names what it costs, from the docs' billed-defaults table", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-cost-trace-"));
  try {
    const file = join(dir, "trace.json");
    const provider = createProviderFromModel("openai:o4-mini", { apiKey: "test-fake-key", fetch: fakeFetch, retry: false, env: {} });
    const solver = agent({ name: "Solver", instructions: "Answer briefly.", model: "openai:o4-mini", tools: [] });
    await runAgent(solver, "What is two plus two?", { providers: [provider], trace: new FileTraceSink(file), autoTracing: false, run: { modelSettings: { reasoningEffort: "low" } } });
    const lines: string[] = [];
    const log = console.log;
    console.log = (line: unknown) => { lines.push(String(line)); };
    try { await showTrace(file); } finally { console.log = log; }
    const requested = lines.findIndex((line) => line.startsWith("model.requested"));
    assert.equal(lines[requested + 2]?.trim(), "- Reasoning summary: auto. A little more output text. Turn off: providerDefaults: { reasoningSummary: false }");
    assert.equal(lines[requested + 3]?.trim(),
      "- Service tier: priority. Billed at OpenAI's priority rate, above the model's standard rate. Turn off: providerDefaults: { serviceTier: false }");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
