// show-trace.ts prints one line per provider default under the Provider defaults line, each with what it costs and its
// own switch, as `omega contract` spells them; says why a default is not on the request; reads OMEGA_TRACE_FILE when no
// path is given; and says which file it read when it finds no run. Fake endpoints answer; no key or network is used.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { agent, createOmega, createProviderFromModel, FileTraceSink, runAgent } from "@omega/core";
import { main as showTrace } from "./show-trace.ts";

const completed = {
  id: "r", object: "response", status: "completed", model: "o4-mini",
  output: [{ type: "message", id: "msg", role: "assistant", status: "completed", content: [{ type: "output_text", text: "4", annotations: [] }] }],
  usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
};
const openaiFetch = (async () => Response.json(completed)) as unknown as typeof fetch;
const anthropicFetch = (async () => Response.json({ id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-4-6",
  content: [{ type: "text", text: "4" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } })) as unknown as typeof fetch;

async function printed(file?: string): Promise<string[]> {
  const lines: string[] = [];
  const log = console.log;
  console.log = (line: unknown) => { lines.push(String(line)); };
  try { await showTrace(file); } finally { console.log = log; }
  return lines;
}
const under = (lines: readonly string[]): string[] => {
  const at = lines.findIndex((line) => line.startsWith("model.requested"));
  const rest = lines.slice(at + 1);
  const end = rest.findIndex((line) => !line.startsWith(" "));
  return (end === -1 ? rest : rest.slice(0, end)).map((line) => line.trim());
};

test("show-trace.ts: one line per default, with its cost and its own switch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-defaults-trace-"));
  try {
    const file = join(dir, "trace.json");
    const provider = createProviderFromModel("openai:o4-mini", { apiKey: "test-fake-key", fetch: openaiFetch, retry: false, env: {} });
    const solver = agent({ name: "Solver", instructions: "Answer briefly.", model: "openai:o4-mini", tools: [] });
    await runAgent(solver, "What is two plus two?", { providers: [provider], trace: new FileTraceSink(file), autoTracing: false, streaming: "off", run: { modelSettings: { reasoningEffort: "low" } } });
    assert.deepEqual(under(await printed(file)), [
      "Provider defaults: reasoning summary auto, priority tier; effort low (run)",
      "- Reasoning summary: auto. A little more output text. Turn off: providerDefaults: { reasoningSummary: false }",
      "- Service tier: priority. Billed at OpenAI's priority rate, above the model's standard rate. Turn off: providerDefaults: { serviceTier: false }"
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("show-trace.ts: an agent that lists no tools, and an agent's providerDefaults a registered provider does not take", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-defaults-trace-"));
  try {
    const file = join(dir, "trace.json");
    const provider = createProviderFromModel("anthropic:claude-sonnet-4-6", { apiKey: "test-fake-key", fetch: anthropicFetch, retry: false, env: {} });
    const solver = agent({ name: "Solver", instructions: "Answer briefly.", model: "anthropic:claude-sonnet-4-6", tools: [], providerDefaults: false });
    await createOmega({ providers: [provider], agents: [solver], trace: new FileTraceSink(file), autoTracing: false, streaming: "off" }).run("What is two plus two?");
    const lines = under(await printed(file));
    assert.ok(lines.includes("- Server tools: none on this request: the agent lists no tools (next to other agents, an agent with no tools list gets none), so the provider leaves out its web search and web fetch."), lines.join("\n"));
    assert.ok(lines.includes("Note: the agent's providerDefaults: false does not apply to a provider the app registered; turn each default off on the provider, as its line says."), lines.join("\n"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("show-trace.ts: reads OMEGA_TRACE_FILE when no path is given, and names the file it read when it finds no run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-defaults-trace-"));
  const before = process.env.OMEGA_TRACE_FILE;
  try {
    const file = join(dir, "trace.json");
    const provider = createProviderFromModel("openai:o4-mini", { apiKey: "test-fake-key", fetch: openaiFetch, retry: false, env: {} });
    const solver = agent({ name: "Solver", instructions: "Answer briefly.", model: "openai:o4-mini", tools: [] });
    await runAgent(solver, "What is two plus two?", { providers: [provider], trace: new FileTraceSink(file), autoTracing: false, streaming: "off" });
    process.env.OMEGA_TRACE_FILE = file;
    assert.ok((await printed()).some((line) => line.startsWith("run.started")));
    process.env.OMEGA_TRACE_FILE = join(dir, "empty.json");
    assert.deepEqual(await printed(), [`No run found in ${join(dir, "empty.json")}. Set OMEGA_TRACE_FILE=${join(dir, "empty.json")} and run an agent first.`]);
  } finally {
    if (before === undefined) delete process.env.OMEGA_TRACE_FILE; else process.env.OMEGA_TRACE_FILE = before;
    rmSync(dir, { recursive: true, force: true });
  }
});
