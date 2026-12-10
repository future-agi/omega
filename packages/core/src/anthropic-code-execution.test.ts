import { describe, expect, it, vi } from "vitest";
import {
  AnthropicMessagesProvider,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineTool,
  type AgentSpec,
  type AnthropicMessagesOptions,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent
} from "./index.js";

// The `serverTools.codeExecution` option: Anthropic's code execution tool (`code_execution_20250825`, no beta header).
// Anthropic docs, "Code execution tool": the response carries `bash_code_execution_tool_result` and
// `text_editor_code_execution_tool_result` blocks and a top-level `container` ({ id, expires_at }); a later request
// passes the id back in the top-level `container` parameter, including the request that continues a `pause_turn`.
// https://platform.claude.com/docs/en/agents-and-tools/tool-use/code-execution-tool

type Block = Record<string, unknown>;
interface Turn { readonly content: Block[]; readonly stopReason: string; readonly container?: { id: string; expires_at: string } | null }

const CONTAINER = { id: "container_011CPMxVD3fHLUhvTqtsQA5w", expires_at: "2026-12-21T00:00:00Z" };
const CODE_BLOCKS: Block[] = [
  { type: "server_tool_use", id: "srvtoolu_1", name: "bash_code_execution", input: { command: "echo secret-input > $OUTPUT_DIR/out.csv" } },
  {
    type: "bash_code_execution_tool_result", tool_use_id: "srvtoolu_1",
    content: { type: "bash_code_execution_result", stdout: "secret-stdout", stderr: "", return_code: 0, content: [{ type: "bash_code_execution_output", file_id: "file_011CNha8iCJcU1wXNR6q4V8w" }] }
  },
  { type: "server_tool_use", id: "srvtoolu_2", name: "text_editor_code_execution", input: { command: "view", path: "notes.txt" } },
  {
    type: "text_editor_code_execution_tool_result", tool_use_id: "srvtoolu_2",
    content: { type: "text_editor_code_execution_view_result", file_type: "text", content: "secret-file-body", num_lines: 1, start_line: 1, total_lines: 1 }
  },
  { type: "server_tool_use", id: "srvtoolu_3", name: "bash_code_execution", input: { command: "false" } },
  { type: "bash_code_execution_tool_result", tool_use_id: "srvtoolu_3", content: { type: "bash_code_execution_tool_result_error", error_code: "unavailable" } },
  { type: "text", text: "Done." }
];
const DONE: Turn = { content: CODE_BLOCKS, stopReason: "end_turn", container: CONTAINER };

function sse(events: readonly Record<string, unknown>[]): Response {
  return new Response(events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" }
  });
}

function turnEvents(turn: Turn, id: string): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [
    { type: "message_start", message: { id, model: "test", usage: { input_tokens: 1, output_tokens: 0 }, ...(turn.container ? { container: turn.container } : {}) } }
  ];
  turn.content.forEach((block, index) => {
    if (block.type === "text") {
      events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
      events.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } });
    } else if (block.type === "server_tool_use" || block.type === "tool_use") {
      events.push({ type: "content_block_start", index, content_block: { type: block.type, id: block.id, name: block.name, input: {} } });
      events.push({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
    } else {
      events.push({ type: "content_block_start", index, content_block: block });
    }
    events.push({ type: "content_block_stop", index });
  });
  events.push({ type: "message_delta", delta: { stop_reason: turn.stopReason, ...(turn.container ? { container: turn.container } : {}) }, usage: { output_tokens: 1, server_tool_use: { code_execution_requests: 3 } } });
  events.push({ type: "message_stop" });
  return events;
}

function anthropic(turns: Turn[], options: Partial<AnthropicMessagesOptions> = {}) {
  const bodies: Record<string, unknown>[] = [];
  const headers: Record<string, string>[] = [];
  let next = 0;
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    headers.push({ ...(init?.headers as Record<string, string>) });
    const turn = turns[Math.min(next, turns.length - 1)]!;
    const id = `msg_${next + 1}`;
    next += 1;
    if (body.stream) return sse(turnEvents(turn, id));
    return Response.json({
      id, model: "test", role: "assistant", content: turn.content, stop_reason: turn.stopReason, container: turn.container ?? null,
      usage: { input_tokens: 1, output_tokens: 1, server_tool_use: { code_execution_requests: 3 } }
    });
  });
  const provider = new AnthropicMessagesProvider({ id: "test", model: "test", authMode: "apiKey", token: () => "unused", fetch, promptCacheTtl: false, contextManagement: false, serverTools: {}, ...options } as AnthropicMessagesOptions);
  return { provider, bodies, headers };
}

async function invoke(provider: ModelProvider, input: ModelRequest, stream: boolean): Promise<ModelResponse> {
  if (!stream) return provider.generate(input);
  let response: ModelResponse | undefined;
  for await (const event of provider.stream!(input) as AsyncIterable<ModelStreamEvent>) {
    if (event.kind === "model.stream.completed") response = event.response;
  }
  return response!;
}

const request: ModelRequest = {
  agent: { id: "code", name: "Code", instructions: "Compute.", model: "test" },
  messages: [{ role: "user", content: "Make a CSV." }],
  modalities: ["text"]
};

const agentSpec: AgentSpec = { id: "code-agent", name: "Code", instructions: "Compute.", model: "test", tools: ["records.lookup"], sandbox: { mode: "none" } };
const lookup = defineTool({
  name: "records.lookup", description: "Looks a record up.", inputSchema: { type: "object", properties: {}, additionalProperties: false },
  async execute() { return { ok: true }; }
});
const run = (provider: ModelProvider, stream: boolean) => new OmegaRuntime({
  providers: new ProviderRegistry().register(provider), tools: new ToolRegistry().register(lookup), maxTurns: 8
}).run(agentSpec, { input: "Go.", ...(stream ? { stream: true } : {}) } as never);

for (const stream of [false, true]) {
  const mode = stream ? "stream" : "generate";

  describe(`Anthropic serverTools.codeExecution (${mode})`, () => {
    it("sends the code execution tool and no beta header", async () => {
      const { provider, bodies, headers } = anthropic([DONE], { serverTools: { codeExecution: true } });
      await invoke(provider, request, stream);
      expect(bodies[0]!.tools).toEqual([{ type: "code_execution_20250825", name: "code_execution" }]);
      expect(bodies[0]!.container).toBeUndefined();
      expect(headers[0]!["anthropic-beta"]).toBeUndefined();
    });

    it("sends a container given in the options on the first request", async () => {
      const { provider, bodies } = anthropic([DONE], { serverTools: { codeExecution: { container: "container_given" } } });
      await invoke(provider, request, stream);
      expect(bodies[0]!.container).toBe("container_given");
    });

    it("reports value-free summaries, the produced file ids, the container and the request count", async () => {
      const { provider } = anthropic([DONE], { serverTools: { codeExecution: true } });
      const response = await invoke(provider, request, stream);
      expect(response.content).toBe("Done.");
      expect(response.metadata?.files).toEqual([{ fileId: "file_011CNha8iCJcU1wXNR6q4V8w" }]);
      expect(response.metadata?.container).toEqual({ id: CONTAINER.id, expiresAt: CONTAINER.expires_at });
      expect(response.metadata?.codeExecutionCalls).toEqual([
        { tool: "bash", ok: true, returnCode: 0, files: 1 },
        { tool: "text_editor", ok: true },
        { tool: "bash", ok: false, errorCode: "unavailable" }
      ]);
      expect(response.metadata?.serverToolUse).toEqual({ codeExecutionRequests: 3 });
      const reported = JSON.stringify([response.metadata?.files, response.metadata?.codeExecutionCalls, response.metadata?.container]);
      for (const value of ["secret-stdout", "secret-file-body", "secret-input"]) expect(reported).not.toContain(value);
    });

    it("sends the container back on the next request of the same conversation, with the blocks unchanged", async () => {
      const { provider, bodies } = anthropic([DONE, DONE], { serverTools: { codeExecution: true } });
      const first = await invoke(provider, request, stream);
      const turn = { role: "assistant" as const, content: first.content, ...(first.metadata !== undefined ? { metadata: first.metadata } : {}) };
      await invoke(provider, { ...request, messages: [...request.messages, turn, { role: "user", content: "Again." }] }, stream);
      expect(bodies[1]!.container).toBe(CONTAINER.id);
      const assistant = (bodies[1]!.messages as { role: string; content: Block[] }[]).find((message) => message.role === "assistant")!;
      expect(assistant.content.map((block) => block.type)).toEqual(CODE_BLOCKS.map((block) => block.type));
    });

    it("sends no container on a conversation that has none", async () => {
      const { provider, bodies } = anthropic([DONE, DONE], { serverTools: { codeExecution: true } });
      await invoke(provider, request, stream);
      await invoke(provider, request, stream);
      expect(bodies[1]!.container).toBeUndefined();
    });

    it("reuses the container when a client tool call follows the code execution in the runtime", async () => {
      const toolTurn: Turn = {
        content: [...CODE_BLOCKS.slice(0, 2), { type: "tool_use", id: "toolu_1", name: "records_lookup", input: {} }],
        stopReason: "tool_use", container: CONTAINER
      };
      const { provider, bodies } = anthropic([toolTurn, { content: [{ type: "text", text: "Done." }], stopReason: "end_turn", container: CONTAINER }], { serverTools: { codeExecution: true } });
      const result = await run(provider, stream);
      expect(result.content).toBe("Done.");
      expect(bodies).toHaveLength(2);
      expect(bodies[0]!.container).toBeUndefined();
      expect(bodies[1]!.container).toBe(CONTAINER.id);
    });

    it("continues a paused turn in the same container in the runtime", async () => {
      const paused: Turn = { content: CODE_BLOCKS.slice(0, 2), stopReason: "pause_turn", container: CONTAINER };
      const { provider, bodies } = anthropic([paused, { content: [{ type: "text", text: "Done." }], stopReason: "end_turn", container: CONTAINER }], { serverTools: { codeExecution: true } });
      const result = await run(provider, stream);
      expect(result.content).toBe("Done.");
      expect(bodies).toHaveLength(2);
      expect(bodies[0]!.container).toBeUndefined();
      expect(bodies[1]!.container).toBe(CONTAINER.id);
      const last = (bodies[1]!.messages as { role: string }[]).at(-1)!;
      expect(last.role).toBe("assistant");
    });
  });
}

describe("Anthropic serverTools.codeExecution options and budgets", () => {
  it("a hard spend budget refuses it, naming serverTools", () => {
    const { provider } = anthropic([DONE], { serverTools: { codeExecution: true } });
    expect(() => provider.hardBudget!.estimateInputTokens(request)).toThrow(/Hard budgets cannot price/);
    expect(() => provider.hardBudget!.estimateInputTokens(request)).toThrow(/serverTools on test/);
  });

  it("is off unless set, and sits next to the web tools", () => {
    expect(() => anthropic([DONE], { serverTools: {} })).not.toThrow();
    const { provider } = anthropic([DONE], { serverTools: { webSearch: {}, codeExecution: true } });
    expect(provider).toBeDefined();
  });

  it.each([
    [false], [{ container: "" }], [{ container: 7 }], [{ version: "1" }], ["yes"], [[]]
  ])("rejects a malformed codeExecution %j at construction", (value) => {
    expect(() => anthropic([DONE], { serverTools: { codeExecution: value } } as never)).toThrow(/serverTools\.codeExecution/);
  });
});
