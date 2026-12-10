import { describe, expect, it, vi } from "vitest";
import { OmegaRuntime, type OmegaRuntimeOptions } from "./runtime.js";
import { ProviderRegistry, StructuredResponsesProvider, type StructuredResponsesOptions } from "./models.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, ModelRequest, ToolApprovalRequest } from "./types.js";

// The runtime decides a remote MCP approval of an OpenAI Responses provider through the run's approveTool, as the
// tool mcp:<server>/<tool>. Deterministic fixtures: an injected fetch, no network.

const agent: AgentSpec = { id: "mcp-bridge", name: "MCP bridge", model: "test", instructions: "Answer.", tools: [], sandbox: { mode: "none" } };
const MESSAGE = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "rolled", annotations: [] }] };
const ASK = { type: "mcp_approval_request", id: "mcpr_1", server_label: "dice", name: "roll", arguments: "{\"sides\":6}" };
const CALL = { type: "mcp_call", id: "mcp_1", server_label: "dice", name: "roll", arguments: "{\"sides\":6}", output: "4" };
const SERVER = { label: "dice", url: "https://mcp.example.test/sse", requireApproval: "always" as const };

function completed(output: readonly Record<string, unknown>[]): Response {
  return Response.json({ id: `resp_${output.length}`, model: "test", status: "completed", output, usage: { input_tokens: 5, output_tokens: 2 } });
}

function fixture(runtimeOptions: Partial<OmegaRuntimeOptions> = {}, providerOptions: Partial<StructuredResponsesOptions> = {}) {
  const bodies: Record<string, unknown>[] = [];
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    if (bodies.length === 1) return completed([ASK]);
    const answer = (body.input as Record<string, unknown>[]).find((item) => item.type === "mcp_approval_response");
    return completed(answer?.approve === true ? [CALL, MESSAGE] : [MESSAGE]);
  });
  const provider = new StructuredResponsesProvider({
    id: "test", model: "test", baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", fetch, retry: false, mcpServers: [SERVER], ...providerOptions
  } as StructuredResponsesOptions);
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider), tools: new ToolRegistry(), trace, streaming: "off", maxTurns: 3, ...runtimeOptions
  });
  const answers = (index: number) => ((bodies[index]?.input ?? []) as Record<string, unknown>[]).filter((item) => item.type === "mcp_approval_response");
  return { runtime, trace, bodies, answers, run: (input: Parameters<OmegaRuntime["run"]>[1] = { input: "Roll a die." }) => runtime.run(agent, input) };
}

async function settle<T>(work: Promise<T>): Promise<T | unknown> {
  return work.then((value) => value, (error: unknown) => error);
}

describe("runtime approveTool decides remote MCP approvals", () => {
  it("asks approveTool with toolName mcp:<server>/<tool> and the model's arguments for a remote MCP approval", async () => {
    const seen: ToolApprovalRequest[] = [];
    const f = fixture({ approveTool: (request) => { seen.push(request); return { approved: true }; } });
    const output = await f.run();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ toolName: "mcp:dice/roll", callId: "mcpr_1", arguments: { sides: 6 }, reason: "Remote MCP server dice asks to call roll" });
    expect(f.answers(1)).toEqual([{ type: "mcp_approval_response", approval_request_id: "mcpr_1", approve: true }]);
    expect(output.content).toBe("rolled");
  });

  it("records tool.approval.requested and tool.approval.resolved for the remote call", async () => {
    const f = fixture({ approveTool: () => ({ approved: true, reviewerId: "ops" }) });
    await f.run();
    const events = await f.trace.list();
    const requested = events.find((event) => event.kind === "tool.approval.requested");
    const resolved = events.find((event) => event.kind === "tool.approval.resolved");
    expect(requested?.data).toMatchObject({ toolName: "mcp:dice/roll", callId: "mcpr_1" });
    expect(resolved?.data).toMatchObject({ toolName: "mcp:dice/roll", callId: "mcpr_1", approved: true, reviewerId: "ops" });
  });

  it("denies with the existing refusal when no approveTool is configured", async () => {
    const f = fixture();
    const output = await f.run();
    expect(f.answers(1)).toEqual([{ type: "mcp_approval_response", approval_request_id: "mcpr_1", approve: false }]);
    const resolved = (await f.trace.list()).find((event) => event.kind === "tool.approval.resolved");
    expect(resolved?.data).toMatchObject({ toolName: "mcp:dice/roll", approved: false, reason: "Tool approval is required, but no approval handler is configured." });
    expect(output.content).toBe("rolled");
  });

  it("approveTool throwing fails the run and the remote call is not approved", async () => {
    const f = fixture({ approveTool: () => { throw new Error("reviewer offline"); } });
    const outcome = await settle(f.run());
    const failed = outcome instanceof Error || (outcome as { content?: unknown }).content !== "rolled";
    expect(failed).toBe(true);
    expect(f.bodies).toHaveLength(1);
  });

  it("approved true on an edited-arguments decision still sends the model's own arguments", async () => {
    const f = fixture({ approveTool: () => ({ approved: true, arguments: { sides: 100 } }) });
    await f.run();
    expect(f.answers(1)).toEqual([{ type: "mcp_approval_response", approval_request_id: "mcpr_1", approve: true }]);
    const sent = JSON.stringify(f.bodies[1]);
    expect(sent).toContain("{\\\"sides\\\":6}");
    expect(sent).not.toContain("100");
  });

  it("approvalRequired is offered mcp:<server>/<tool> and a returned undefined still asks (no auto-approve under unannotatedTools allow)", async () => {
    const offered: unknown[][] = [];
    const approveTool = vi.fn(() => ({ approved: false, reason: "not today" }));
    const f = fixture({ unannotatedTools: "allow", approvalRequired: (tool, call) => { offered.push([tool, call.name, call.arguments]); return undefined; }, approveTool });
    await f.run();
    expect(offered).toEqual([[undefined, "mcp:dice/roll", { sides: 6 }]]);
    expect(approveTool).toHaveBeenCalledTimes(1);
    expect(f.answers(1)).toEqual([{ type: "mcp_approval_response", approval_request_id: "mcpr_1", approve: false, reason: "not today" }]);
  });

  it("a server label with a slash or a control character is denied without asking approveTool", async () => {
    for (const label of ["docs/internal", "docs\u0007"]) {
      const bodies: Record<string, unknown>[] = [];
      const provider = new StructuredResponsesProvider({
        id: "test", model: "test", baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", retry: false, mcpServers: [SERVER],
        fetch: async (_url: string | URL | Request, init?: RequestInit) => {
          bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return bodies.length === 1 ? completed([{ ...ASK, server_label: label }]) : completed([MESSAGE]);
        }
      } as StructuredResponsesOptions);
      const approveTool = vi.fn(() => ({ approved: true }));
      const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: new ToolRegistry(), streaming: "off", maxTurns: 3, approveTool });
      await runtime.run(agent, { input: "Roll a die." });
      expect(approveTool, label).not.toHaveBeenCalled();
      const answers = (bodies[1]?.input as Record<string, unknown>[]).filter((item) => item.type === "mcp_approval_response");
      expect(answers, label).toEqual([{ type: "mcp_approval_response", approval_request_id: "mcpr_1", approve: false }]);
    }
  });

  it("a RunInput metadata field named mcpApprover is not forwarded to the provider", async () => {
    const planted = vi.fn(async () => ({ approved: true }));
    const requests: ModelRequest[] = [];
    const approveTool = vi.fn(() => ({ approved: false }));
    const f = fixture({ approveTool });
    const original = StructuredResponsesProvider.prototype.generate;
    const spy = vi.spyOn(StructuredResponsesProvider.prototype, "generate").mockImplementation(function (this: StructuredResponsesProvider, request: ModelRequest) {
      requests.push(request);
      return original.call(this, request);
    });
    try {
      await f.run({ input: "Roll a die.", metadata: { mcpApprover: planted as never } });
    } finally {
      spy.mockRestore();
    }
    expect(planted).not.toHaveBeenCalled();
    expect(approveTool).toHaveBeenCalledTimes(1);
    expect(requests.length).toBeGreaterThan(0);
    for (const request of requests) expect(request.mcpApprover).not.toBe(planted);
    expect(f.answers(1)).toEqual([{ type: "mcp_approval_response", approval_request_id: "mcpr_1", approve: false }]);
  });
});

describe("a remote MCP call denied for want of approveTool is announced once per run", () => {
  const ASK_TWO = { ...ASK, id: "mcpr_2", name: "flip" };
  const WARNING = "Remote MCP call dice/roll was denied: no approveTool is configured.";
  const emitted = () => vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);

  it("emits one warning line, with a code, for a denied call in a run", async () => {
    const warn = emitted();
    try {
      const f = fixture();
      await f.run();
      const lines = warn.mock.calls.map((call) => String(call[0])).filter((line) => line.startsWith("Remote MCP call"));
      expect(lines).toEqual([WARNING]);
      expect(warn.mock.calls.find((call) => String(call[0]) === WARNING)?.[1]).toMatchObject({ code: "OMEGA_MCP_CALL_DENIED" });
    } finally { warn.mockRestore(); }
  });

  it("warns again in the next run", async () => {
    const warn = emitted();
    try {
      const a = fixture();
      await a.run();
      const b = fixture();
      await b.run();
      expect(warn.mock.calls.map((call) => String(call[0])).filter((line) => line === WARNING)).toHaveLength(2);
    } finally { warn.mockRestore(); }
  });

  it("does not warn when approveTool is configured and denies", async () => {
    const warn = emitted();
    try {
      const f = fixture({ approveTool: () => ({ approved: false, reason: "no" }) });
      await f.run();
      expect(warn.mock.calls.map((call) => String(call[0])).filter((line) => line.startsWith("Remote MCP call"))).toEqual([]);
    } finally { warn.mockRestore(); }
  });

  it("keeps the two denied asks of one response to one line", async () => {
    const warn = emitted();
    try {
      const bodies: Record<string, unknown>[] = [];
      const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return bodies.length === 1 ? completed([ASK, ASK_TWO]) : completed([MESSAGE]);
      });
      const provider = new StructuredResponsesProvider({
        id: "test", model: "test", baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", fetch, retry: false, mcpServers: [SERVER]
      } as StructuredResponsesOptions);
      const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: new ToolRegistry(), trace: new InMemoryTraceSink(), streaming: "off", maxTurns: 3 });
      await runtime.run(agent, { input: "Roll a die." });
      expect(warn.mock.calls.map((call) => String(call[0])).filter((line) => line.startsWith("Remote MCP call"))).toEqual([WARNING]);
    } finally { warn.mockRestore(); }
  });
});

describe("approvalRequired returning the boolean true on a remote MCP call", () => {
  it("denies without asking approveTool, as a non-string answer does for any tool", async () => {
    const approveTool = vi.fn(() => ({ approved: true }));
    const f = fixture({ approveTool, approvalRequired: (() => true) as unknown as OmegaRuntimeOptions["approvalRequired"] });
    await f.run();
    expect(approveTool).not.toHaveBeenCalled();
    expect(f.answers(1)).toEqual([{ type: "mcp_approval_response", approval_request_id: "mcpr_1", approve: false }]);
  });
});

describe("the reason approveTool gives for a denied remote MCP call", () => {
  const SECRET = "sk-proj-abcdefghijklmnopqrstuvwxyz0123456789ABCD";
  const reasonOf = async (f: ReturnType<typeof fixture>) => {
    const events = await f.trace.list();
    return events.find((event) => event.kind === "tool.approval.resolved")?.data.reason;
  };

  it("reaches the model on the approval response", async () => {
    const f = fixture({ approveTool: () => ({ approved: false, reason: "billing tools are off limits" }) });
    await f.run();
    expect(f.answers(1)).toEqual([{ type: "mcp_approval_response", approval_request_id: "mcpr_1", approve: false, reason: "billing tools are off limits" }]);
  });

  it("is cut to 200 characters and redacted before the model and the trace see it", async () => {
    const f = fixture({ approveTool: () => ({ approved: false, reason: `no ${SECRET} ${"z".repeat(300)}` }) });
    await f.run();
    const [answer] = f.answers(1) as { reason: string }[];
    expect(answer!.reason.length).toBeLessThanOrEqual(200);
    expect(answer!.reason.startsWith("no [REDACTED:secret.openai-key] ")).toBe(true);
    const traced = String(await reasonOf(f));
    expect(traced.length).toBeLessThanOrEqual(200);
    expect(traced).not.toContain(SECRET);
    expect(JSON.stringify([f.bodies[1], await f.trace.list()])).not.toContain(SECRET);
  });

  it("is absent from the approval response when approveTool gives none", async () => {
    const f = fixture({ approveTool: () => ({ approved: false }) });
    await f.run();
    expect(f.answers(1)).toEqual([{ type: "mcp_approval_response", approval_request_id: "mcpr_1", approve: false }]);
  });

  it("never carries an argument value", async () => {
    const f = fixture({ approveTool: () => ({ approved: false, reason: "sides is too many" }) });
    await f.run();
    expect(JSON.stringify(f.answers(1))).not.toContain("\"sides\":6");
  });
});

describe("remote MCP calls in the trace", () => {
  it("model.responded counts the remote MCP calls and denials of its turn, with no names or values", async () => {
    const f = fixture({ approveTool: () => ({ approved: true }) });
    await f.run();
    const responded = (await f.trace.list()).filter((event) => event.kind === "model.responded");
    expect(responded.at(-1)?.data).toMatchObject({ mcpCalls: 1 });
    expect(responded.at(-1)?.data).not.toHaveProperty("mcpDenials");
  });

  it("model.responded counts a denied call", async () => {
    const f = fixture({ approveTool: () => ({ approved: false, reason: "no" }) });
    await f.run();
    const responded = (await f.trace.list()).filter((event) => event.kind === "model.responded");
    expect(responded.at(-1)?.data).toMatchObject({ mcpDenials: 1 });
  });
});
