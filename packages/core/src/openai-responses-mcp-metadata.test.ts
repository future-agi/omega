import { describe, expect, it, vi } from "vitest";
import { StructuredResponsesProvider, type ModelRequest, type StructuredResponsesOptions } from "./index.js";

// Value-free response metadata of the Responses provider: `metadata.mcpListings` (one entry per `mcp_list_tools`
// item) and `metadata.background` (the background acknowledgement and the poll count). Deterministic wire fixtures.

const request: ModelRequest = {
  agent: { id: "meta", name: "Meta", instructions: "Answer.", model: "test" },
  messages: [{ role: "user", content: "Roll a die." }],
  modalities: ["text"]
};
const MESSAGE = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "done", annotations: [] }] };
const LIST_S1 = {
  type: "mcp_list_tools", id: "mcpl_1", server_label: "s1",
  tools: [{ name: "tool-alpha-name", input_schema: { type: "object" } }, { name: "tool-beta-name", input_schema: {} }, { name: "tool-gamma-name", input_schema: {} }]
};
const LIST_ERR = { type: "mcp_list_tools", id: "mcpl_2", server_label: "s2", tools: [], error: "listing exploded: leaky-error-text" };
const LIST_S3 = { type: "mcp_list_tools", id: "mcpl_3", server_label: "s3", tools: [{ name: "tool-delta-name", input_schema: {} }] };
const CALL = { type: "mcp_call", id: "mcp_1", server_label: "s1", name: "tool-alpha-name", arguments: "{\"arg\":\"arg-secret-value\"}", output: "output-secret-text", error: null, status: "completed" };
const ASK = { type: "mcp_approval_request", id: "mcpr_1", server_label: "s1", name: "tool-alpha-name", arguments: "{\"arg\":\"arg-secret-value\"}" };
const URL_ = "https://mcp.example.test/url-secret-path";
const SERVER = { label: "s1", url: URL_, authorization: "bearer-secret-token", headers: { "x-key": "header-secret-value" }, requireApproval: "never" as const };

function responses(outputs: Record<string, unknown>[][]) {
  let turn = 0;
  const fetch = vi.fn(async () => {
    const output = outputs[Math.min(turn++, outputs.length - 1)]!;
    return Response.json({ id: `resp_${turn}`, model: "test", status: "completed", output, usage: { input_tokens: 5, output_tokens: 2 } });
  });
  const build = (extra: Record<string, unknown> = {}) => new StructuredResponsesProvider({
    id: "test", model: "test", baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", fetch, ...extra
  } as StructuredResponsesOptions);
  return { build, fetch };
}

describe("OpenAI Responses metadata.mcpListings", () => {
  it("reports a listing as { server, toolCount, isError }", async () => {
    const t = responses([[LIST_S1, MESSAGE]]);
    const response = await t.build({ mcpServers: [SERVER] }).generate(request);
    expect(response.metadata?.mcpListings).toEqual([{ server: "s1", toolCount: 3, isError: false }]);
  });

  it("marks an errored listing", async () => {
    const t = responses([[LIST_ERR, MESSAGE]]);
    const response = await t.build({ mcpServers: [SERVER] }).generate(request);
    expect(response.metadata?.mcpListings).toEqual([{ server: "s2", toolCount: 0, isError: true }]);
  });

  it("sums the listings of both responses across an approval round, in order", async () => {
    const t = responses([[LIST_S1, ASK], [LIST_S3, CALL, MESSAGE]]);
    const response = await t.build({ mcpServers: [{ ...SERVER, requireApproval: "always" }], mcpApproval: () => true }).generate(request);
    expect(response.metadata?.mcpListings).toEqual([
      { server: "s1", toolCount: 3, isError: false },
      { server: "s3", toolCount: 1, isError: false }
    ]);
    expect(response.metadata?.mcpCalls).toEqual([{ server: "s1", tool: "tool-alpha-name", isError: false }]);
  });

  it("carries no tool names, urls, headers, tokens, arguments or output text", async () => {
    const t = responses([[LIST_S1, LIST_ERR, CALL, MESSAGE]]);
    const response = await t.build({ mcpServers: [SERVER] }).generate(request);
    const listings = JSON.stringify(response.metadata?.mcpListings);
    expect(listings).toContain("s1");
    for (const forbidden of ["tool-alpha", "tool-beta", "tool-gamma", "url-secret", "bearer-secret", "header-secret", "arg-secret", "output-secret", "leaky-error", "input_schema"]) {
      expect(listings).not.toContain(forbidden);
    }
    const calls = JSON.stringify(response.metadata?.mcpCalls);
    for (const forbidden of ["url-secret", "bearer-secret", "header-secret", "arg-secret", "output-secret"]) expect(calls).not.toContain(forbidden);
    expect(JSON.stringify(response.metadata)).not.toMatch(/url-secret|bearer-secret|header-secret|arg-secret|output-secret|leaky-error|tool-beta|tool-gamma/);
  });

  it("adds no mcpListings when the response lists none", async () => {
    const t = responses([[CALL, MESSAGE]]);
    const response = await t.build({ mcpServers: [SERVER] }).generate(request);
    expect(Object.hasOwn(response.metadata ?? {}, "mcpListings")).toBe(false);
  });
});

function background(opts: { echo?: boolean; id?: boolean; polls: number; mcpOutputs?: Record<string, unknown>[] }) {
  let polls = 0;
  const fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (method === "POST") {
      return Response.json({
        ...(opts.id === false ? {} : { id: "resp_bg" }), object: "response", status: opts.polls === 0 ? "completed" : "queued",
        ...(opts.echo === false ? {} : { background: true }), model: "test", output: opts.polls === 0 ? (opts.mcpOutputs ?? [MESSAGE]) : []
      });
    }
    void url;
    polls += 1;
    return Response.json({ id: "resp_bg", object: "response", status: polls >= opts.polls ? "completed" : "in_progress", background: true, model: "test", output: polls >= opts.polls ? (opts.mcpOutputs ?? [MESSAGE]) : [] });
  });
  const provider = new StructuredResponsesProvider({
    id: "test", model: "test", baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", fetch, background: true, backgroundPoll: { intervalMs: 1 }
  } as StructuredResponsesOptions);
  return { provider, fetch };
}

describe("OpenAI Responses metadata.background", () => {
  it("reports requested, acknowledged and the poll count", async () => {
    const t = background({ polls: 3 });
    const response = await t.provider.generate(request);
    expect(response.metadata?.background).toEqual({ requested: true, acknowledged: true, polls: 3 });
  });

  it("reports zero polls when the create answer is already complete", async () => {
    const t = background({ polls: 0 });
    const response = await t.provider.generate(request);
    expect(response.metadata?.background).toEqual({ requested: true, acknowledged: true, polls: 0 });
  });

  it("reports acknowledged false when the echo is missing, and when the id is missing", async () => {
    const noEcho = await background({ polls: 2, echo: false }).provider.generate(request);
    expect(noEcho.metadata?.background).toEqual({ requested: true, acknowledged: false, polls: 2 });
    const noId = await background({ polls: 0, id: false }).provider.generate(request);
    expect(noId.metadata?.background).toEqual({ requested: true, acknowledged: false, polls: 0 });
  });

  it("is absent without background", async () => {
    const t = responses([[MESSAGE]]);
    const response = await t.build().generate(request);
    expect(Object.hasOwn(response.metadata ?? {}, "background")).toBe(false);
    expect(Object.hasOwn(response.metadata ?? {}, "mcpListings")).toBe(false);
  });

  it("leaves the metadata of a plain response as before (pin)", async () => {
    const t = responses([[MESSAGE]]);
    const response = await t.build().generate(request);
    expect(response.metadata === undefined || Object.keys(response.metadata).every((key) => key === "providerResponseId")).toBe(true);
  });
});
