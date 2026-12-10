import { describe, expect, it, vi } from "vitest";
import { OmegaRuntime, type OmegaRuntimeOptions } from "./runtime.js";
import { ProviderRegistry, StructuredResponsesProvider, type StructuredResponsesOptions } from "./models.js";
import { OpenAIResponsesMcpApprovalRequiredError } from "./index.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, ModelRequest, ModelResponse, ModelStreamEvent } from "./types.js";

// A streamed OpenAI Responses turn that asks a remote MCP approval: with a decider, the approval round is sent
// non-streamed through the same guards as generate(), and its answer ends the stream. Deterministic fixtures: an
// injected fetch that answers a streamed request with SSE and a non-streamed one with JSON; no keys, no network.

const agent: AgentSpec = { id: "mcp-stream", name: "MCP stream", model: "test", instructions: "Answer.", tools: [], sandbox: { mode: "none" } };
const MESSAGE = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "rolled a 4", annotations: [] }] };
const DENIED = { type: "message", id: "msg_2", role: "assistant", status: "completed", content: [{ type: "output_text", text: "I could not roll", annotations: [] }] };
const ASK = { type: "mcp_approval_request", id: "mcpr_1", server_label: "dice", name: "roll", arguments: "{\"sides\":6}" };
const CALL = { type: "mcp_call", id: "mcp_1", server_label: "dice", name: "roll", arguments: "{\"sides\":6}", output: "4" };
const SERVER = { label: "dice", url: "https://mcp.example.test/sse", requireApproval: "always" as const };
const BASE_REQUEST: ModelRequest = {
  agent: { id: "mcp", name: "Mcp", instructions: "Answer.", model: "test" },
  messages: [{ role: "user", content: "Roll a die." }],
  modalities: ["text"]
};

const INTRO = { type: "message", id: "msg_0", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Let me roll. ", annotations: [] }] };

function sse(output: readonly Record<string, unknown>[]): Response {
  const events = [
    { type: "response.created", response: { id: "resp_s", model: "test", status: "in_progress", output: [] } },
    ...output.flatMap((item, index) => item.type === "message"
      ? [{ type: "response.output_text.delta", item_id: item.id, output_index: index, content_index: 0, delta: "Let me roll. " }]
      : []),
    ...output.flatMap((item, index) => [
      { type: "response.output_item.added", output_index: index, item },
      { type: "response.output_item.done", output_index: index, item }
    ]),
    { type: "response.completed", response: { id: "resp_s", model: "test", status: "completed", output, usage: { input_tokens: 5, output_tokens: 2 } } }
  ];
  return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

function json(output: readonly Record<string, unknown>[], id: string): Response {
  return Response.json({ id, model: "test", status: "completed", output, usage: { input_tokens: 7, output_tokens: 3 } });
}

/** A request without an approval answer asks (as SSE when streamed); each later one is answered by `round`, or by the answer it carries. */
function server(round?: (index: number) => readonly Record<string, unknown>[], streamedTurn: readonly Record<string, unknown>[] = [ASK]) {
  const bodies: Record<string, unknown>[] = [];
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    const answer = (body.input as Record<string, unknown>[]).find((item) => item.type === "mcp_approval_response");
    if (answer === undefined) return body.stream === true ? sse(streamedTurn) : json([ASK], "resp_1");
    if (round !== undefined) return json(round(bodies.length - 1), `resp_${bodies.length}`);
    return json(answer?.approve === true ? [CALL, MESSAGE] : [DENIED], `resp_${bodies.length}`);
  });
  return { bodies, fetch };
}

function provider(fetch: typeof globalThis.fetch, options: Partial<StructuredResponsesOptions> = {}): StructuredResponsesProvider {
  return new StructuredResponsesProvider({
    id: "test", model: "test", baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", fetch, retry: false, mcpServers: [SERVER], ...options
  } as StructuredResponsesOptions);
}

function fixture(runtimeOptions: Partial<OmegaRuntimeOptions> = {}) {
  const s = server();
  const trace = new InMemoryTraceSink();
  const streamed: ModelStreamEvent[] = [];
  const responses: ModelResponse[] = [];
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider(s.fetch as unknown as typeof globalThis.fetch)), tools: new ToolRegistry(), trace, maxTurns: 3,
    ...runtimeOptions
  });
  const answers = (index: number) => ((s.bodies[index]?.input ?? []) as Record<string, unknown>[]).filter((item) => item.type === "mcp_approval_response");
  return { ...s, trace, streamed, answers, responses,
    run: () => runtime.run(agent, { input: "Roll a die." }, { onModelStreamEvent: (event) => { streamed.push(event); }, onModelResponse: (response) => { responses.push(response); } }) };
}

async function drain(events: AsyncIterable<ModelStreamEvent>): Promise<ModelStreamEvent[]> {
  const seen: ModelStreamEvent[] = [];
  for await (const event of events) seen.push(event);
  return seen;
}

/** The stream's events; a stream that throws fails the test by assertion, with the error's message shown. */
async function streamed(events: AsyncIterable<ModelStreamEvent>): Promise<ModelStreamEvent[]> {
  let seen: ModelStreamEvent[] = [];
  const error = await rejection(async () => { seen = await drain(events); });
  expect(error instanceof Error ? error.message : error).toBeUndefined();
  return seen;
}

/** The run's output; a run that throws fails the test by assertion, with the error's message shown. */
async function completes<T>(work: Promise<T>): Promise<T> {
  const outcome = await work.then((value) => ({ value }), (error: unknown) => ({ error }));
  expect("error" in outcome ? (outcome.error instanceof Error ? outcome.error.message : outcome.error) : undefined).toBeUndefined();
  return (outcome as { value: T }).value;
}

async function rejection(work: () => Promise<unknown>): Promise<unknown> {
  try { await work(); } catch (error) { return error; }
  return undefined;
}

function completedOf(events: readonly ModelStreamEvent[]) {
  const done = events.find((event) => event.kind === "model.stream.completed");
  return done?.kind === "model.stream.completed" ? done.response : undefined;
}

describe("a streamed run sends a remote MCP approval round non-streamed", () => {
  it("(a) approveTool approves: the run completes with the post-approval answer, and the trace records the approval", async () => {
    const f = fixture({ approveTool: () => ({ approved: true, reviewerId: "ops" }) });
    const output = await completes(f.run());
    expect(output.content).toBe("rolled a 4");
    expect(f.bodies).toHaveLength(2);
    expect(f.responses.at(-1)?.metadata?.mcpCalls).toEqual([{ server: "dice", tool: "roll", isError: false }]);
    expect(f.bodies[0]?.stream).toBe(true);
    expect(f.bodies[1]?.stream).not.toBe(true);
    expect(f.answers(1)).toEqual([{ type: "mcp_approval_response", approval_request_id: "mcpr_1", approve: true }]);
    const events = await f.trace.list();
    expect(events.find((event) => event.kind === "tool.approval.requested")?.data).toMatchObject({ toolName: "mcp:dice/roll", callId: "mcpr_1" });
    expect(events.find((event) => event.kind === "tool.approval.resolved")?.data).toMatchObject({ toolName: "mcp:dice/roll", approved: true, reviewerId: "ops" });
    // The stream callback sees the answer as a delta, then the completed event.
    const kinds = f.streamed.map((event) => event.kind);
    expect(kinds.filter((kind) => kind === "model.stream.completed")).toHaveLength(1);
    expect(f.streamed.some((event) => event.kind === "model.stream.delta" && event.content === "rolled a 4")).toBe(true);
    expect(kinds.lastIndexOf("model.stream.delta")).toBeLessThan(kinds.indexOf("model.stream.completed"));
  });

  it("(a) on the provider: the completed event carries the answer, the MCP call and the usage of both requests", async () => {
    const s = server();
    const events = await streamed(provider(s.fetch as unknown as typeof globalThis.fetch).stream({ ...BASE_REQUEST, mcpApprover: async () => ({ approved: true }) }));
    const response = completedOf(events);
    expect(response?.content).toBe("rolled a 4");
    expect(response?.metadata?.mcpCalls).toEqual([{ server: "dice", tool: "roll", isError: false }]);
    expect(response?.usage).toMatchObject({ inputTokens: 12, outputTokens: 5 });
  });

  it("(b) approveTool denies: the run completes and the denial is recorded as non-streamed records it", async () => {
    const f = fixture({ approveTool: () => ({ approved: false }) });
    const output = await completes(f.run());
    expect(output.content).toBe("I could not roll");
    expect(f.answers(1)).toEqual([{ type: "mcp_approval_response", approval_request_id: "mcpr_1", approve: false }]);
    expect((await f.trace.list()).find((event) => event.kind === "tool.approval.resolved")?.data).toMatchObject({ toolName: "mcp:dice/roll", approved: false });
    // The run's response lists the denial, as a non-streamed run's does.
    expect(f.responses.at(-1)?.metadata?.mcpApprovalDenials).toEqual([{ server: "dice", tool: "roll", reason: "approveTool denied the call" }]);

    const s = server();
    const events = await streamed(provider(s.fetch as unknown as typeof globalThis.fetch).stream({ ...BASE_REQUEST, mcpApprover: async () => ({ approved: false }) }));
    expect(completedOf(events)?.metadata?.mcpApprovalDenials).toEqual([{ server: "dice", tool: "roll", reason: "the approver denied the call" }]);
    const plain = server();
    const generated = await provider(plain.fetch as unknown as typeof globalThis.fetch, {}).generate({ ...BASE_REQUEST, mcpApprover: async () => ({ approved: false }) });
    expect(completedOf(events)?.metadata?.mcpApprovalDenials).toEqual(generated.metadata?.mcpApprovalDenials);
  });

  it("(b) an mcpApproval callback decides a streamed call on its own", async () => {
    const s = server();
    const callback = vi.fn(async () => false);
    const events = await streamed(provider(s.fetch as unknown as typeof globalThis.fetch, { mcpApproval: callback }).stream(BASE_REQUEST));
    expect(callback).toHaveBeenCalledTimes(1);
    expect(completedOf(events)?.metadata?.mcpApprovalDenials).toEqual([{ server: "dice", tool: "roll", reason: "mcpApproval denied the call" }]);
  });

  it("(c) no approver: a streamed run throws OpenAIResponsesMcpApprovalRequiredError and sends no round", async () => {
    const f = fixture();
    const error = await rejection(() => f.run());
    expect(error).toBeInstanceOf(OpenAIResponsesMcpApprovalRequiredError);
    expect((error as Error).message).toContain("pass approveTool to runAgent (or set mcpApproval) to decide remote MCP calls, or set streaming: \"off\"");
    expect(f.bodies).toHaveLength(1);

    const s = server();
    const bridgeOff = await rejection(() => drain(provider(s.fetch as unknown as typeof globalThis.fetch, { mcpApprovalBridge: false })
      .stream({ ...BASE_REQUEST, mcpApprover: async () => ({ approved: true }) })));
    expect(bridgeOff).toBeInstanceOf(OpenAIResponsesMcpApprovalRequiredError);
    expect(s.bodies).toHaveLength(1);
  });

  it("(d) the round cap holds in a stream: a server that keeps asking stops at the cap", async () => {
    const s = server(() => [ASK]);
    const approver = vi.fn(async () => ({ approved: true }));
    const error = await rejection(() => drain(provider(s.fetch as unknown as typeof globalThis.fetch).stream({ ...BASE_REQUEST, mcpApprover: approver })));
    expect(approver).toHaveBeenCalledTimes(8);
    expect(error).toBeInstanceOf(OpenAIResponsesMcpApprovalRequiredError);
    expect((error as Error).message).toContain("the server kept asking after 8 rounds");
    expect(s.bodies).toHaveLength(9);
    expect(approver).toHaveBeenCalledTimes(8);
  });

  it("text streamed before the approval request stays, and the answer follows it", async () => {
    const s = server(undefined, [INTRO, ASK]);
    const events = await streamed(provider(s.fetch as unknown as typeof globalThis.fetch).stream({ ...BASE_REQUEST, mcpApprover: async () => ({ approved: true }) }));
    const deltas = events.filter((event) => event.kind === "model.stream.delta").map((event) => event.content);
    expect(deltas).toEqual(["Let me roll. ", "rolled a 4"]);
    expect(completedOf(events)?.content).toBe("Let me roll. rolled a 4");
  });

  it("a provider without mcpServers, or a stream-only backend, throws and sends no round", async () => {
    for (const options of [{ mcpServers: undefined }, { requireStream: true }] as Partial<StructuredResponsesOptions>[]) {
      const s = server();
      const approver = vi.fn(async () => ({ approved: true }));
      const error = await rejection(() => drain(provider(s.fetch as unknown as typeof globalThis.fetch, options).stream({ ...BASE_REQUEST, mcpApprover: approver })));
      expect(error).toBeInstanceOf(OpenAIResponsesMcpApprovalRequiredError);
      expect(approver).not.toHaveBeenCalled();
      expect(s.bodies).toHaveLength(1);
    }
  });

  it("totalTimeoutMs applies before a round, as in generate()", async () => {
    const s = server();
    const error = await rejection(() => drain(provider(s.fetch as unknown as typeof globalThis.fetch, { totalTimeoutMs: 1 })
      .stream({ ...BASE_REQUEST, mcpApprover: async () => { await new Promise((resolve) => setTimeout(resolve, 20)); return { approved: true }; } })));
    expect((error as Error).name).toBe("TimeoutError");
    expect(s.bodies).toHaveLength(1);
  });
});
