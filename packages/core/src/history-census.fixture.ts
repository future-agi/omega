import { AnthropicMessagesProvider, OmegaRuntime, ProviderRegistry, ToolRegistry, defineTool, type AgentSpec } from "./index.js";

/**
 * A long-horizon loop on the real Anthropic provider with a scripted `fetch`: the model asks for a tool each turn
 * (some turns with a sentence of text first), then answers. Records every request body, so a test can read the
 * history the provider was sent. Deterministic: no network, no clock in the bodies.
 */
export interface CensusOptions {
  readonly turns?: number;
  readonly model?: string;
  readonly toolOutput?: string;
  readonly runtimeOptions?: Record<string, unknown>;
  readonly agent?: Partial<AgentSpec>;
}

export interface CensusResult {
  readonly bodies: any[];
  readonly answer: string;
  readonly toolCalls: string[];
}

export async function runCensus(options: CensusOptions = {}): Promise<CensusResult> {
  const turns = options.turns ?? 8;
  const model = options.model ?? "claude-opus-5-5";
  const bodies: any[] = [];
  const toolCalls: string[] = [];
  let call = 0;
  const provider = new AnthropicMessagesProvider({
    id: `anthropic:${model}`, model, authMode: "apiKey", token: () => "sk-ant-api03-x",
    fetch: (async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      call += 1;
      const content: any[] = call <= turns
        ? [
            { type: "text", text: `Step ${call}: reading file ${call}.` },
            { type: "tool_use", id: `toolu_${call}`, name: "read_file", input: { path: `f${call}.txt` } }
          ]
        : [{ type: "text", text: "All done." }];
      const stopReason = call <= turns ? "tool_use" : "end_turn";
      if (bodies[bodies.length - 1].stream === true) {
        const events: Record<string, unknown>[] = [
          { type: "message_start", message: { id: `msg_${call}`, model, usage: { input_tokens: 100, output_tokens: 0 } } }
        ];
        content.forEach((block, index) => {
          if (block.type === "text") {
            events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } },
              { type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } });
          } else {
            events.push({ type: "content_block_start", index, content_block: { type: "tool_use", id: block.id, name: block.name, input: {} } },
              { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
          }
          events.push({ type: "content_block_stop", index });
        });
        events.push({ type: "message_delta", delta: { stop_reason: stopReason }, usage: { output_tokens: 20 } }, { type: "message_stop" });
        return new Response(events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
      }
      return new Response(JSON.stringify({
        id: `msg_${call}`, model, type: "message", role: "assistant", content,
        stop_reason: stopReason, usage: { input_tokens: 100, output_tokens: 20 }
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch
  });
  const tools = new ToolRegistry().register(defineTool({
    name: "read_file",
    description: "Read a file.",
    inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false },
    annotations: { readOnly: true },
    execute: ({ path }: { path: string }) => {
      toolCalls.push(path);
      return { path, text: options.toolOutput ?? `contents of ${path}` };
    }
  }));
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools,
    maxTurns: turns + 4,
    ...(options.runtimeOptions ?? {})
  } as any);
  const output = await runtime.run({
    id: "census-agent", name: "Census", instructions: "Read the files, then answer.",
    model: provider.id, tools: ["read_file"], sandbox: { mode: "none" },
    ...(options.agent ?? {})
  } as AgentSpec, { input: "Read the files.", sessionId: "census-session" });
  return { bodies, answer: typeof output.content === "string" ? output.content : JSON.stringify(output.content), toolCalls };
}

/** Per request: the role and block-type census of every message, with no values. */
export function census(bodies: readonly any[]): { roles: string; blocks: Record<string, number> }[] {
  return bodies.map((body) => {
    const blocks: Record<string, number> = {};
    for (const message of body.messages as any[]) {
      const content = Array.isArray(message.content) ? message.content : [{ type: "text" }];
      for (const block of content) blocks[`${message.role}:${block.type}`] = (blocks[`${message.role}:${block.type}`] ?? 0) + 1;
    }
    return { roles: (body.messages as any[]).map((message) => message.role[0]).join(""), blocks };
  });
}
