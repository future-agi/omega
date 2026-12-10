// The model call card says which provider defaults the call applied, in one row that opens to the list and how to turn
// each off, and shows the reasoning summary the provider returned, closed until opened. A call with none shows neither.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioTraceModelCall, StudioTraceTree } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { ModelDetails } from "./CallsTab.js";
import { TraceDetails } from "./TraceDetails.js";

const at = (ms: number) => new Date(Date.parse("2026-11-22T10:00:00.000Z") + ms).toISOString();
const tokens = { input: 12, output: 9, reasoning: 0, total: 21, reportedCalls: 1 };
const cost = { usd: null, pricedCalls: 0, unpriced: [] };
function model(call: Partial<StudioTraceModelCall["call"]>): StudioTraceModelCall {
  return {
    kind: "model", id: "m1", parentId: null, nodeId: "weather", occurrence: 1, status: "succeeded", startedAt: at(0), endedAt: at(50), offsetMs: 0, durationMs: 50, tokens, cost,
    call: { callId: "m1", model: "anthropic:claude-sonnet-4-6", turn: 0, startedAt: at(0), durationMs: 50, usage: { inputTokens: 12, outputTokens: 9, totalTokens: 21 }, costUsd: null, toolCalls: [],
      content: { promptSource: "step-input", prompt: [{ role: "user", content: "Weather?" }], response: "Sunny." }, ...call }
  };
}
const tree = (node: StudioTraceModelCall): StudioTraceTree => ({
  runId: "workflow_run_1", status: "succeeded", live: false, contentLane: "local", throughSeq: 3, startedAt: at(0), endedAt: at(60),
  wallMs: 60, agentMs: 60, humanWaitMs: 0, idleMs: 0, modelCalls: 1, toolCalls: 0, tokens, cost, nodes: [node]
});
const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
const html = (node: StudioTraceModelCall) => renderToStaticMarkup(<ConnectionProvider connection={connection}><TraceDetails node={node} tree={tree(node)} actions={{ openStep: () => undefined }} /></ConnectionProvider>);

describe("provider defaults on the model call card", () => {
  it("Anthropic: one row, and the list with how to turn each off", () => {
    const out = html(model({ appliedDefaults: { provider: "anthropic", betas: ["context-management-2025-06-27", "compact-2026-01-12"],
      contextManagement: ["clear_thinking_20251015", "clear_tool_uses_20250919", "compact_20260112"], cacheTtl: "1h", serverTools: ["web_search", "web_fetch"], optedOut: [] } }));
    expect(out).toContain('data-testid="trace-provider-defaults"');
    expect(out).toContain("Context management on · cache 1 h · server tools: web search, web fetch");
    expect(out).toContain("providerDefaults: { serverTools: false }");
    expect(out).toContain("context-management-2025-06-27");
  });

  it("OpenAI: reasoning summary and tier, and the summary text closed by default", () => {
    const out = html(model({ model: "openai:o4-mini", appliedDefaults: { provider: "openai", betas: [], contextManagement: [], serverTools: [], reasoningSummary: "auto", serviceTier: "priority", optedOut: [] },
      content: { promptSource: "step-input", prompt: [{ role: "user", content: "Weather?" }], response: "Sunny.", reasoningSummary: "The user asked about Lisbon." } }));
    expect(out).toContain("Reasoning summary auto · priority tier");
    expect(out).toContain('data-testid="trace-reasoning-summary"');
    expect(out).toContain("<summary>Reasoning summary</summary>");
    expect(out).toContain("The user asked about Lisbon.");
    expect(out).not.toMatch(/<details[^>]*open/);
  });

  it("defaults turned off: the row says which", () => {
    const out = html(model({ appliedDefaults: { provider: "anthropic", betas: [], contextManagement: [], serverTools: [], optedOut: ["serverTools", "promptCacheTtl", "contextManagement"] } }));
    expect(out).toContain("Turned off: server tools, cache lifetime, context management");
  });

  it("a call with no defaults shows no row and no summary", () => {
    const out = html(model({}));
    expect(out).not.toContain("trace-provider-defaults");
    expect(out).not.toContain("trace-reasoning-summary");
  });

  it("the step's call card shows the same row and summary", () => {
    const call = model({ model: "openai:o4-mini", appliedDefaults: { provider: "openai", betas: [], contextManagement: [], serverTools: [], reasoningSummary: "auto", serviceTier: "priority", optedOut: [] },
      content: { promptSource: "step-input", prompt: [{ role: "user", content: "Weather?" }], response: "Sunny.", reasoningSummary: "The user asked about Lisbon." } }).call;
    const out = renderToStaticMarkup(<ModelDetails call={call} />);
    expect(out).toContain('data-testid="call-provider-defaults"');
    expect(out).toContain("Reasoning summary auto · priority tier");
    expect(out).toContain('data-testid="call-reasoning-summary"');
    expect(renderToStaticMarkup(<ModelDetails call={model({}).call} />)).not.toContain("call-provider-defaults");
  });
});
