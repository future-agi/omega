import { describe, expect, it, vi } from "vitest";
import {
  createProviderFromModel,
  OpenAIResponsesMcpApprovalRequiredError,
  StructuredResponsesProvider,
  type ModelRequest,
  type StructuredResponsesOptions
} from "./index.js";

// Remote MCP approvals decided through the request's mcpApprover (set by the runtime from the run's approveTool).
// Deterministic fixtures: an injected fetch, no network.

const BASE_REQUEST: ModelRequest = {
  agent: { id: "mcp", name: "Mcp", instructions: "Answer.", model: "test" },
  messages: [{ role: "user", content: "Roll a die." }],
  modalities: ["text"]
};
const MESSAGE = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "done", annotations: [] }] };
const ASK = { type: "mcp_approval_request", id: "mcpr_1", server_label: "dice", name: "roll", arguments: "{\"sides\":6}" };
const SERVER = { label: "dice", url: "https://mcp.example.test/sse", requireApproval: "always" as const };

type Approver = NonNullable<ModelRequest["mcpApprover"]>;

function completed(output: readonly Record<string, unknown>[]): Response {
  return Response.json({ id: "resp_1", model: "test", status: "completed", output, usage: { input_tokens: 5, output_tokens: 2 } });
}

function harness(options: Partial<StructuredResponsesOptions> = {}, first: readonly Record<string, unknown>[] = [ASK]) {
  const bodies: Record<string, unknown>[] = [];
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return bodies.length === 1 ? completed(first) : completed([MESSAGE]);
  });
  const provider = new StructuredResponsesProvider({
    id: "test", model: "test", baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", fetch, retry: false, mcpServers: [SERVER], ...options
  } as StructuredResponsesOptions);
  return { provider, bodies, fetch };
}

function approvalAnswers(body: Record<string, unknown> | undefined): unknown[] {
  const input = Array.isArray(body?.input) ? body.input as Record<string, unknown>[] : [];
  return input.filter((item) => item.type === "mcp_approval_response");
}

async function rejection(work: () => Promise<unknown>): Promise<unknown> {
  try { await work(); } catch (error) { return error; }
  return undefined;
}

describe("remote MCP approvals through the request mcpApprover", () => {
  it("routes an mcp approval request to the request mcpApprover with server, tool and arguments", async () => {
    const t = harness();
    const approver = vi.fn<Approver>(async () => ({ approved: true }));
    await t.provider.generate({ ...BASE_REQUEST, mcpApprover: approver });
    expect(approver).toHaveBeenCalledTimes(1);
    expect(approver.mock.calls[0]![0]).toEqual({ id: "mcpr_1", server: "dice", tool: "roll", arguments: "{\"sides\":6}" });
  });

  it("sends mcp_approval_response approve:true when the bridge approves", async () => {
    const t = harness();
    const response = await t.provider.generate({ ...BASE_REQUEST, mcpApprover: async () => ({ approved: true }) });
    expect(t.bodies).toHaveLength(2);
    expect(approvalAnswers(t.bodies[1])).toEqual([{ type: "mcp_approval_response", approval_request_id: "mcpr_1", approve: true }]);
    expect(response.content).toBe("done");
  });

  it("sends approve:false when the bridge denies and runs no further call", async () => {
    const t = harness();
    const response = await t.provider.generate({ ...BASE_REQUEST, mcpApprover: async () => ({ approved: false }) });
    expect(t.bodies).toHaveLength(2);
    expect(approvalAnswers(t.bodies[1])).toEqual([{ type: "mcp_approval_response", approval_request_id: "mcpr_1", approve: false }]);
    expect(response.metadata?.mcpCalls ?? []).toEqual([]);
  });

  it("denies when the bridge throws and approves nothing", async () => {
    const t = harness();
    const error = await rejection(() => t.provider.generate({ ...BASE_REQUEST, mcpApprover: async () => { throw new Error("reviewer offline"); } }));
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("reviewer offline");
    expect(t.bodies).toHaveLength(1);
  });

  it("an explicit mcpApproval callback wins and a false answer is not overridden by the bridge", async () => {
    const callback = vi.fn(async () => false);
    const t = harness({ mcpApproval: callback });
    const approver = vi.fn<Approver>(async () => ({ approved: true }));
    await t.provider.generate({ ...BASE_REQUEST, mcpApprover: approver });
    expect(callback).toHaveBeenCalledTimes(1);
    expect(approver).not.toHaveBeenCalled();
    expect(approvalAnswers(t.bodies[1])).toEqual([{ type: "mcp_approval_response", approval_request_id: "mcpr_1", approve: false }]);
  });

  it("mcpApprovalBridge false keeps OpenAIResponsesMcpApprovalRequiredError with no callback", async () => {
    const t = harness({ mcpApprovalBridge: false });
    const approver = vi.fn<Approver>(async () => ({ approved: true }));
    const error = await rejection(() => t.provider.generate({ ...BASE_REQUEST, mcpApprover: approver }));
    expect(error).toBeInstanceOf(OpenAIResponsesMcpApprovalRequiredError);
    expect(approver).not.toHaveBeenCalled();
    expect(t.bodies).toHaveLength(1);
  });

  it("an ask without an arguments string is denied without calling the bridge", async () => {
    const { arguments: _omitted, ...bare } = ASK;
    const t = harness({}, [bare]);
    const approver = vi.fn<Approver>(async () => ({ approved: true }));
    await t.provider.generate({ ...BASE_REQUEST, mcpApprover: approver });
    expect(approver).not.toHaveBeenCalled();
    expect(approvalAnswers(t.bodies[1])).toEqual([{ type: "mcp_approval_response", approval_request_id: "mcpr_1", approve: false }]);
  });

  it("mcpApprovalBridge must be a boolean (TypeError, value-free)", () => {
    const build = () => harness({ mcpApprovalBridge: "secret-flag-value" as unknown as boolean });
    expect(build).toThrow(TypeError);
    expect(build).toThrow(/mcpApprovalBridge/);
    expect(build).toThrow(/^(?!.*secret-flag-value)/s);
  });

  it("createProviderFromModel passes mcpApprovalBridge on openai: and throws a TypeError naming it on anthropic:", async () => {
    const bodies: unknown[] = [];
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => { bodies.push(init?.body); return completed([ASK]); });
    const provider = createProviderFromModel("openai:gpt-5-mini", { apiKey: "sk-test", fetch, retry: false, mcpServers: [SERVER], mcpApprovalBridge: false });
    const approver = vi.fn<Approver>(async () => ({ approved: true }));
    const error = await rejection(() => provider.generate({ ...BASE_REQUEST, mcpApprover: approver }));
    expect(error).toBeInstanceOf(OpenAIResponsesMcpApprovalRequiredError);
    expect(approver).not.toHaveBeenCalled();
    const build = () => createProviderFromModel("anthropic:claude-sonnet-4-6", { apiKey: "sk-test", fetch, mcpApprovalBridge: false });
    expect(build).toThrow(TypeError);
    expect(build).toThrow(/mcpApprovalBridge.*OpenAI Responses route/);
  });

  it("the refusal without any decider names both mcpApproval and approveTool and carries no argument values", async () => {
    const t = harness();
    const error = await rejection(() => t.provider.generate(BASE_REQUEST));
    expect(error).toBeInstanceOf(OpenAIResponsesMcpApprovalRequiredError);
    expect((error as Error).message).toContain("dice/roll");
    expect((error as Error).message).toContain("set mcpApproval or run with approveTool");
    expect((error as Error).message).not.toContain("sides");
  });
});

describe("remote MCP denials are reported without argument values", () => {
  const denyWith = (reason?: string): Approver => (async () => ({ approved: false, ...(reason !== undefined ? { reason } : {}) })) as Approver;

  it("lists a denied call in metadata.mcpApprovalDenials with the server, the tool and the approver's reason", async () => {
    const t = harness();
    const response = await t.provider.generate({ ...BASE_REQUEST, mcpApprover: denyWith("no approveTool is configured") });
    expect(response.metadata?.mcpApprovalDenials).toEqual([{ server: "dice", tool: "roll", reason: "no approveTool is configured" }]);
    expect(JSON.stringify(response.metadata)).not.toContain("sides");
  });

  it("names the approver as the reason when it gives none", async () => {
    const t = harness();
    const response = await t.provider.generate({ ...BASE_REQUEST, mcpApprover: denyWith() });
    expect(response.metadata?.mcpApprovalDenials).toEqual([{ server: "dice", tool: "roll", reason: "the approver denied the call" }]);
  });

  it("lists a denial by the mcpApproval callback", async () => {
    const t = harness({ mcpApproval: async () => false });
    const response = await t.provider.generate(BASE_REQUEST);
    expect(response.metadata?.mcpApprovalDenials).toEqual([{ server: "dice", tool: "roll", reason: "mcpApproval denied the call" }]);
  });

  it("lists an ask that carries no arguments", async () => {
    const { arguments: _omitted, ...bare } = ASK;
    const t = harness({}, [bare]);
    const response = await t.provider.generate({ ...BASE_REQUEST, mcpApprover: async () => ({ approved: true }) });
    expect(response.metadata?.mcpApprovalDenials).toEqual([{ server: "dice", tool: "roll", reason: "the request carries no arguments" }]);
  });

  it("adds no denial list when every call is approved", async () => {
    const t = harness();
    const response = await t.provider.generate({ ...BASE_REQUEST, mcpApprover: async () => ({ approved: true }) });
    expect(response.metadata?.mcpApprovalDenials).toBeUndefined();
  });

  it("tells a run with mcpApprovalBridge false that approveTool is not asked", async () => {
    const t = harness({ mcpApprovalBridge: false });
    const error = await rejection(() => t.provider.generate({ ...BASE_REQUEST, mcpApprover: async () => ({ approved: true }) }));
    expect(error).toBeInstanceOf(OpenAIResponsesMcpApprovalRequiredError);
    expect((error as Error).message).toContain("mcpApprovalBridge is false, so approveTool is not asked: set mcpApproval, or remove mcpApprovalBridge: false.");
    expect((error as Error).message).not.toContain("run with approveTool");
  });
});

describe("the approver's own reason", () => {
  const SECRET = "sk-proj-abcdefghijklmnopqrstuvwxyz0123456789ABCD";

  it("lists a reason longer than 200 characters cut to 200 with a mark, not replaced by the stock reason", async () => {
    const t = harness();
    const long = "x".repeat(300);
    const response = await t.provider.generate({ ...BASE_REQUEST, mcpApprover: async () => ({ approved: false, reason: long }) });
    expect(response.metadata?.mcpApprovalDenials).toEqual([{ server: "dice", tool: "roll", reason: `${"x".repeat(199)}…` }]);
  });

  it("lists a reason with a secret-shaped span redacted", async () => {
    const t = harness();
    const response = await t.provider.generate({ ...BASE_REQUEST, mcpApprover: async () => ({ approved: false, reason: `blocked: token ${SECRET} is in the plan` }) });
    const listed = JSON.stringify(response.metadata?.mcpApprovalDenials);
    expect(listed).not.toContain(SECRET);
    expect(listed).toContain("blocked: token [REDACTED:secret.openai-key] is in the plan");
  });

  it("sends a shared reason to the model on the approval response, redacted and cut to 200 characters", async () => {
    const t = harness();
    await t.provider.generate({ ...BASE_REQUEST, mcpApprover: async () => ({ approved: false, shareReason: true, reason: `no ${SECRET} ${"y".repeat(300)}` }) });
    const [answer] = approvalAnswers(t.bodies[1]) as { reason?: string }[];
    expect(answer?.reason).toBeTypeOf("string");
    expect(answer!.reason!.length).toBeLessThanOrEqual(200);
    expect(answer!.reason).toContain("no [REDACTED:secret.openai-key] ");
    expect(JSON.stringify(t.bodies[1])).not.toContain(SECRET);
  });

  it("keeps a reason within 200 UTF-16 units without splitting a character, and treats invisible-only text as no reason", async () => {
    const t = harness();
    const emoji = await t.provider.generate({ ...BASE_REQUEST, mcpApprover: async () => ({ approved: false, reason: "\u{1F600}".repeat(150) }) });
    const listed = (emoji.metadata?.mcpApprovalDenials as { reason: string }[])[0]!.reason;
    expect(listed.length).toBeLessThanOrEqual(200);
    expect(listed).toBe(`${"\u{1F600}".repeat(99)}…`);
    const u = harness();
    const blank = await u.provider.generate({ ...BASE_REQUEST, mcpApprover: async () => ({ approved: false, shareReason: true, reason: "\u200b\u202e\n" }) });
    expect(blank.metadata?.mcpApprovalDenials).toEqual([{ server: "dice", tool: "roll", reason: "the approver denied the call" }]);
    expect(approvalAnswers(u.bodies[1])).toEqual([{ type: "mcp_approval_response", approval_request_id: "mcpr_1", approve: false }]);
  });

  it("redacts a secret-shaped span that has an invisible format character inside it", async () => {
    const t = harness();
    const split = `${SECRET.slice(0, 20)}\u200b${SECRET.slice(20)}`;
    const response = await t.provider.generate({ ...BASE_REQUEST, mcpApprover: async () => ({ approved: false, shareReason: true, reason: `blocked: token ${split} is in the plan` }) });
    const listed = JSON.stringify(response.metadata?.mcpApprovalDenials);
    expect(listed).toContain("blocked: token [REDACTED:secret.openai-key] is in the plan");
    for (const part of [SECRET.slice(0, 20), SECRET.slice(20)]) expect(listed).not.toContain(part);
    const [answer] = approvalAnswers(t.bodies[1]) as { reason?: string }[];
    expect(answer?.reason).toBe("blocked: token [REDACTED:secret.openai-key] is in the plan");
  });

  it("sends no reason to the model when the approver did not share one", async () => {
    const t = harness();
    await t.provider.generate({ ...BASE_REQUEST, mcpApprover: async () => ({ approved: false, reason: "the approver's own stock text" }) });
    expect(approvalAnswers(t.bodies[1])).toEqual([{ type: "mcp_approval_response", approval_request_id: "mcpr_1", approve: false }]);
  });
});

describe("the approval-required messages", () => {
  it("ends the bridge-off message with one period", async () => {
    const t = harness({ mcpApprovalBridge: false });
    const error = await rejection(() => t.provider.generate({ ...BASE_REQUEST, mcpApprover: async () => ({ approved: true }) }));
    expect((error as Error).message).not.toContain("..");
    expect((error as Error).message.endsWith("mcpApprovalBridge: false.")).toBe(true);
  });

  it("tells a streamed call to use a non-streamed one, in the words of runAgent", async () => {
    const events = [
      { type: "response.created", response: { id: "resp_1", model: "test", status: "in_progress", output: [] } },
      { type: "response.output_item.added", output_index: 0, item: { ...ASK } },
      { type: "response.output_item.done", output_index: 0, item: ASK },
      { type: "response.completed", response: { id: "resp_1", model: "test", status: "completed", output: [ASK], usage: { input_tokens: 5, output_tokens: 2 } } }
    ];
    const fetch = vi.fn(async () => new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } }));
    const provider = new StructuredResponsesProvider({ id: "test", model: "test", baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", fetch, retry: false, mcpServers: [SERVER] } as StructuredResponsesOptions);
    const error = await rejection(async () => { for await (const _event of provider.stream(BASE_REQUEST)) void _event; });
    expect(error).toBeInstanceOf(OpenAIResponsesMcpApprovalRequiredError);
    const message = (error as Error).message;
    expect(message).toContain("remote MCP approvals in a stream need a decider: pass approveTool to runAgent (or set mcpApproval) to decide remote MCP calls, or set streaming: \"off\"");
    expect(message).not.toContain("..");
    expect(message).not.toContain("use generate with mcpApproval");
  });
});
