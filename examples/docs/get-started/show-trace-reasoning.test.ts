// show-trace.ts names the reasoning summary OpenAI returned under the model call. A trace file keeps each streamed
// piece's length, not its text, so the line gives the summary's length and says where its text is shown (Studio's model
// call). A fake OpenAI endpoint answers; no key or network is used.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { agent, createProviderFromModel, FileTraceSink, runAgent } from "@omega/core";
import { main as showTrace } from "./show-trace.ts";

const message = { type: "message", id: "msg", role: "assistant", status: "completed", content: [{ type: "output_text", text: "4", annotations: [] }] };
const completed = { id: "r", object: "response", status: "completed", model: "o4-mini", output: [message], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };

function fakeFetch(summary: readonly string[]): typeof fetch {
  const reasoning = { type: "reasoning", id: "rs", summary: summary.length === 0 ? [] : [{ type: "summary_text", text: summary.join("") }] };
  const events = [
    { type: "response.created", response: { ...completed, status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs", summary: [] } },
    ...summary.map((delta) => ({ type: "response.reasoning_summary_text.delta", item_id: "rs", output_index: 0, summary_index: 0, delta })),
    { type: "response.output_item.done", output_index: 0, item: reasoning },
    { type: "response.output_text.delta", item_id: "msg", output_index: 1, content_index: 0, delta: "4" },
    { type: "response.output_item.done", output_index: 1, item: message },
    { type: "response.completed", response: { ...completed, output: [reasoning, message] } }
  ];
  return (async () => new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { status: 200, headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch;
}

async function shown(summary: readonly string[]): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), "omega-reasoning-trace-"));
  try {
    const file = join(dir, "trace.json");
    const provider = createProviderFromModel("openai:o4-mini", { apiKey: "test-fake-key", fetch: fakeFetch(summary), retry: false, env: {}, reasoningEffort: "low" });
    const solver = agent({ name: "Solver", instructions: "Answer briefly.", model: "openai:o4-mini", tools: [] });
    await runAgent(solver, "What is two plus two?", { providers: [provider], trace: new FileTraceSink(file), autoTracing: false });
    const lines: string[] = [];
    const log = console.log;
    console.log = (line: unknown) => { lines.push(String(line)); };
    try { await showTrace(file); } finally { console.log = log; }
    return lines;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const under = (lines: string[]) => lines[lines.findIndex((line) => line.startsWith("model.responded")) + 1]?.trim();

const NOTE = "(the trace keeps its length; Studio's model call shows the text)";

test("show-trace.ts: the reasoning summary is named under the model call, by its length", async () => {
  const pieces = ["Two plus two is basic arithmetic.", "\nThe answer is 4."];
  assert.equal(under(await shown(pieces)), `Reasoning summary: ${pieces.join("").length} characters ${NOTE}`);
});

test("show-trace.ts: a long summary sent in one piece is counted whole", async () => {
  const long = `${"Adding two and two ".repeat(10)}gives four.`;
  assert.equal(under(await shown([long])), `Reasoning summary: ${long.length} characters ${NOTE}`);
});

test("show-trace.ts: a call without a reasoning summary prints no summary line", async () => {
  const lines = await shown([]);
  // The reply's summary line ("Reasoning summary: <N> characters ...") is absent; the per-default line stays.
  assert.equal(lines.some((line) => /^Reasoning summary: \d+ characters /.test(line.trim())), false, lines.join("\n"));
  assert.ok(lines.some((line) => line.trim().startsWith("- Reasoning summary: auto. ")), lines.join("\n"));
});
