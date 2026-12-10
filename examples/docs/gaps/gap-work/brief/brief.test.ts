// From a brief to a first run, keyless: the brief compiler, the app, the eval and simulation
// runners, the evidence packet and the readiness verdict are the real runtime, on the built-in
// offline echo model, which repeats the question it is asked.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { main as connectors } from "./connectors.ts";
import { main as firstRun } from "./first-run.ts";
import { main as smallest } from "./smallest.ts";

const printed = (log: { mock: { calls: { arguments: unknown[] }[] } }) =>
  log.mock.calls.map((call) => String(call.arguments[0]));

const PAGE = fileURLToPath(new URL("../../../../../docs/public-docs/how-to/agents/build-an-agent-from-a-brief.md", import.meta.url));

/** The lines of the page's ```text block that follows the output-of marker naming `script`. */
function pageOutput(script: string): string[] {
  const lines = readFileSync(PAGE, "utf8").split("\n");
  const at = lines.findIndex((line) => line.startsWith("<!-- output-of: ") && line.includes(`/brief/${script} -->`));
  assert.ok(at > -1, `the page shows the output of ${script}`);
  assert.equal(lines[at + 1], "```text");
  const end = lines.indexOf("```", at + 2);
  assert.ok(end > at, `the output block of ${script} is closed`);
  return lines.slice(at + 2, end);
}

test("a brief becomes a plan: keywords pick the category, tools, guardrails and first-run assets", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const plan = await smallest();
  assert.deepEqual(printed(log), [
    "category: research, title: Research Analyst Agent",
    "tools: web_search, read_url, extract_pdf, quote_sources, approval_request",
    "skills: source-triage, citation-review, approval-aware-execution",
    "guardrails: no-secrets, cite-uncertainty, approval-for-external-actions",
    "memory scopes: agent, workspace",
    "workflow: input -> agent -> approval -> final",
    "first-run stages: create, connect, prove, operate, learn, ship",
    "eval cases: 8, simulation turns: 6",
    "templates: support-operator, sandboxed-engineer, realtime-voice-operator, research-analyst, personal-operator"
  ]);
  assert.deepEqual(plan.signals, ["research", "governed"]);
});

test("createAgentSpecFromBuilderBrief returns the plan's agent", async () => {
  const { createAgentBuilderPlanFromBrief, createAgentSpecFromBuilderBrief } = await import("@omega/core");
  const { BRIEF } = await import("./smallest.ts");
  const options = { id: "filings_analyst", model: "echo" };
  assert.deepEqual(createAgentSpecFromBuilderBrief(BRIEF, options), createAgentBuilderPlanFromBrief(BRIEF, options).agent);
});

test("without the word approval, the same brief gets no approval guardrail", async () => {
  const { createAgentBuilderPlanFromBrief } = await import("@omega/core");
  const plan = createAgentBuilderPlanFromBrief(
    "Create a research analyst agent that reads public company filings, cites every source it uses, " +
      "and asks before sending anything outside the team."
  );
  assert.deepEqual(plan.guardrails, ["no-secrets", "cite-uncertainty"]);
});

test("first run on echo: the wiring passes, the judged suite does not, readiness is blocked", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await firstRun(undefined);
  assert.deepEqual(printed(log), [
    "agent filings_analyst on echo: Echo: What did the latest filing say about revenue?",
    "wiring suite: 8/8 passed",
    "strict suite: 0/8 passed",
    "rehearsal: 6/6 turns passed",
    "readiness: blocked",
    "  blocker: first-run-eval: 0/8 judged cases passed"
  ]);
  assert.ok(result.wiring.caseResults.every((c) => c.judgeResults.length === 0), "the default cases carry no judges");
  assert.ok(result.strict.caseResults.every((c) => c.judgeResults.some((j) => !j.passed)));
  assert.equal(result.packet.receipts.evalResult.passed, false);
  assert.deepEqual(result.packet.receipts.evalResult.evidenceRefs, ["filings_analyst-strict"]);
  assert.equal(result.readiness.ready, false);
});

test("a tool you pass replaces the scaffold of the same name; the others stay scaffolds", async () => {
  const { createOmegaAppFromBrief, tool } = await import("@omega/core");
  const webSearch = tool({
    name: "web_search",
    description: "Search the web.",
    inputSchema: { query: "string" },
    execute: () => ({ results: [] })
  });
  const { BRIEF } = await import("./smallest.ts");
  const created = createOmegaAppFromBrief(BRIEF, { bundle: false, tools: [webSearch] });
  assert.equal(created.app.tools.get("web_search")?.description, "Search the web.");
  assert.notEqual(created.app.tools.get("read_url"), undefined, "the scaffold is still registered");
});

test("connectors: the catalog by kind, a resolved list, an unknown id, and a kit", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const kit = await connectors();
  const lines = printed(log);
  assert.equal(lines[0], "channel: 31 connectors (0 available, 0 partial, 31 planned)");
  assert.ok(lines.includes("Unknown Omega connector: tool.teleport"));
  assert.ok(lines.includes("workflow: input -> agent -> approval -> output"));
  assert.equal(kit.agent.model, "echo");
  assert.deepEqual(kit.connectors.map((c) => c.id), ["channel.webchat", "tool.web-search", "tool.files"]);
  // The agent gets only tools with an executor; the planned ones are recorded, not given to it.
  assert.deepEqual(kit.agent.tools, ["web_search", "file_list", "file_read", "file_write", "file_delete", "file_move"]);
  assert.ok(lines.includes("planned, not given to the agent: gateway_receive, message_send, file_search, apply_patch"));
});

test("connectors: the page shows every line the run prints, so a catalog status change cannot leave it stale", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await connectors();
  const lines = printed(log);
  // Error Tracking names no MCP server the CLI can sign in to, so it is a planned account connector.
  assert.ok(lines.includes("integration: 15 connectors (1 available, 0 partial, 14 planned)"));
  assert.deepEqual(pageOutput("connectors.ts"), lines);
});
