import { describe, expect, it, vi } from "vitest";
import {
  AnthropicMessagesProvider,
  createProviderFromModel,
  type AnthropicMessagesOptions,
  type ModelProvider,
  type ModelRequest,
  type ModelToolChoice
} from "./index.js";
import { bedrockConverseBody, bedrockModelTraits } from "./bedrock-converse.js";

// Named tool_choice and parallel-tool-call control on Anthropic Messages, and named choice on Bedrock Converse.
// Wire shapes follow Anthropic "Define tools" > "Forcing tool use", "Parallel tool use" > "Disable parallel tool use",
// and the AWS Bedrock Runtime ToolChoice / SpecificToolChoice reference.
const named = (name: string): ModelToolChoice => ({ type: "tool", name }) as unknown as ModelToolChoice;
const tool = (name: string) => ({ name, description: "Look up a record.", inputSchema: { type: "object" } });
function request(extra: Partial<ModelRequest> = {}, tools = [tool("records.lookup")]): ModelRequest {
  return {
    agent: { id: "anthropic-choice", name: "Anthropic choice", instructions: "Look up a record.", model: "test" },
    messages: [{ role: "user", content: "Look up a record." }],
    modalities: ["text"],
    tools,
    ...extra
  };
}

async function invoke(provider: ModelProvider, input: ModelRequest, stream: boolean): Promise<void> {
  if (stream) {
    if (provider.stream === undefined) throw new Error("Expected a streaming provider");
    for await (const _event of provider.stream(input)) { /* drain */ }
  } else {
    await provider.generate(input);
  }
}

function sse(events: readonly Record<string, unknown>[]): Response {
  return new Response(events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" }
  });
}

function anthropic(options: Partial<AnthropicMessagesOptions> = {}) {
  const bodies: Record<string, unknown>[] = [];
  const bytes: string[] = [];
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const serialized = String(init?.body);
    bytes.push(serialized);
    const body = JSON.parse(serialized) as Record<string, unknown>;
    bodies.push(body);
    if (body.stream) {
      return sse([
        { type: "message_start", message: { id: "msg_1", model: "test", usage: { input_tokens: 1, output_tokens: 0 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
        { type: "message_stop" }
      ]);
    }
    return Response.json({
      id: "msg_1", model: "test", role: "assistant", content: [{ type: "text", text: "done" }],
      stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 }
    });
  });
  const token = vi.fn(() => "unused");
  const provider = new AnthropicMessagesProvider({ id: "test", model: "test", authMode: "apiKey", promptCacheTtl: false, contextManagement: false, serverTools: {}, token, fetch, ...options });
  return { provider, fetch, token, bodies, bytes };
}

for (const stream of [false, true]) {
  const mode = stream ? "stream" : "generate";

  describe(`Anthropic ${mode} named tool choice`, () => {
    it("serializes the selected tool by its sanitized wire name", async () => {
      const { provider, bodies } = anthropic();
      const input = request({ toolChoice: named("records.lookup") });
      await invoke(provider, input, stream);
      expect(bodies[0]?.tool_choice).toEqual({ type: "tool", name: "records_lookup" });
      expect(bodies[0]?.tools).toEqual([expect.objectContaining({ name: "records_lookup" })]);
      expect(input.toolChoice).toEqual({ type: "tool", name: "records.lookup" });
    });

    it("uses the collision-safe declaration name for the selected tool", async () => {
      const { provider, bodies } = anthropic();
      await invoke(provider, request({ toolChoice: named("records.lookup") }, [tool("records_lookup"), tool("records.lookup")]), stream);
      expect(bodies[0]?.tool_choice).toEqual({ type: "tool", name: "records_lookup_2" });
      expect(bodies[0]?.tools).toEqual([expect.objectContaining({ name: "records_lookup" }), expect.objectContaining({ name: "records_lookup_2" })]);
    });

    it("rejects an undeclared tool before auth and fetch", async () => {
      const { provider, fetch, token } = anthropic();
      await expect(invoke(provider, request({ toolChoice: named("missing") }), stream)).rejects.toThrow(/toolChoice.*missing.*not declared/);
      await expect(invoke(provider, request({ toolChoice: named("records.lookup") }, []), stream)).rejects.toThrow(/toolChoice.*not declared/);
      expect(fetch).not.toHaveBeenCalled();
      expect(token).not.toHaveBeenCalled();
    });

    it("refuses a named choice with manual extended thinking (budget_tokens) before auth and fetch", async () => {
      const { provider, fetch, token } = anthropic({ thinkingBudget: 2048 });
      await expect(invoke(provider, request({ toolChoice: named("records.lookup") }), stream))
        .rejects.toThrow(/cannot honor named toolChoice .*records\.lookup.* while Anthropic extended thinking .*budget_tokens/);
      expect(fetch).not.toHaveBeenCalled();
      expect(token).not.toHaveBeenCalled();
    });

    it("sends a named choice with adaptive thinking, which the docs allow", async () => {
      const { provider, bodies } = anthropic({ thinkingEffort: "high" });
      await invoke(provider, request({ toolChoice: named("records.lookup") }), stream);
      expect(bodies[0]?.thinking).toEqual({ type: "adaptive" });
      expect(bodies[0]?.tool_choice).toEqual({ type: "tool", name: "records_lookup" });
    });

    it("sends a named choice when the request turns configured thinking off", async () => {
      const { provider, bodies } = anthropic({ thinkingBudget: 2048 });
      await invoke(provider, request({ toolChoice: named("records.lookup"), reasoningEffort: "" }), stream);
      expect(bodies[0]).not.toHaveProperty("thinking");
      expect(bodies[0]?.tool_choice).toEqual({ type: "tool", name: "records_lookup" });
    });
  });

  describe(`Anthropic ${mode} tool choice controls off (an Anthropic-compatible vendor)`, () => {
    it("toolChoiceControls: false refuses a named choice and parallelToolCalls before auth and fetch", async () => {
      const { provider, fetch, token } = anthropic({ toolChoiceControls: false });
      await expect(invoke(provider, request({ toolChoice: named("records.lookup") }), stream))
        .rejects.toThrow(/does not support named toolChoice/);
      await expect(invoke(provider, request({ parallelToolCalls: false }), stream))
        .rejects.toThrow(/does not support request parallelToolCalls/);
      expect(fetch).not.toHaveBeenCalled();
      expect(token).not.toHaveBeenCalled();
    });

    it("defaults to refusing on a third-party base URL and to sending on Anthropic's own API, unless set", async () => {
      // A user pointing the provider at an Anthropic-compatible server (MiniMax documents tool_choice auto only).
      const thirdParty = anthropic({ baseUrl: "https://api.minimax.io/anthropic" });
      await expect(invoke(thirdParty.provider, request({ toolChoice: named("records.lookup") }), stream))
        .rejects.toThrow(/does not support named toolChoice/);
      await expect(invoke(thirdParty.provider, request({ parallelToolCalls: false }), stream))
        .rejects.toThrow(/does not support request parallelToolCalls/);
      expect(thirdParty.fetch).not.toHaveBeenCalled();
      for (const baseUrl of ["https://api.anthropic.com@api.minimax.io", "http://api.anthropic.com", "not a url"]) {
        const lookalike = anthropic({ baseUrl });
        await expect(invoke(lookalike.provider, request({ toolChoice: named("records.lookup") }), stream))
          .rejects.toThrow(/does not support named toolChoice/);
      }
      const own = anthropic({ baseUrl: "https://api.anthropic.com/" });
      await invoke(own.provider, request({ toolChoice: named("records.lookup") }), stream);
      expect(own.bodies.at(-1)?.tool_choice).toMatchObject({ type: "tool" });
      const optedIn = anthropic({ baseUrl: "https://anthropic-proxy.example.test", toolChoiceControls: true });
      await invoke(optedIn.provider, request({ parallelToolCalls: false }), stream);
      expect(optedIn.bodies.at(-1)?.tool_choice).toMatchObject({ disable_parallel_tool_use: true });
    });

    it("toolChoiceControls: false still sends auto, required and none", async () => {
      const { provider, bodies } = anthropic({ toolChoiceControls: false });
      await invoke(provider, request({ toolChoice: "auto" }), stream);
      await invoke(provider, request({ toolChoice: "required" }), stream);
      await invoke(provider, request({ toolChoice: "none" }), stream);
      expect(bodies.map((body) => body.tool_choice)).toEqual([{ type: "auto" }, { type: "any" }, { type: "none" }]);
    });

    it("a models.dev MiniMax route refuses a named choice and parallelToolCalls: false before fetch", async () => {
      const fetch = vi.fn(async () => Response.json({}));
      const provider = createProviderFromModel("minimax:MiniMax-M2", { env: { MINIMAX_API_KEY: "mm-key" }, fetch });
      await expect(invoke(provider, request({ toolChoice: named("records.lookup") }), stream))
        .rejects.toThrow(/does not support named toolChoice/);
      await expect(invoke(provider, request({ parallelToolCalls: false }), stream))
        .rejects.toThrow(/does not support request parallelToolCalls/);
      expect(fetch).not.toHaveBeenCalled();
    });
  });

  describe(`Anthropic ${mode} required tool choice and thinking`, () => {
    it("sends required as any with adaptive thinking, which the docs allow", async () => {
      const { provider, bodies } = anthropic({ thinkingEffort: "high" });
      await invoke(provider, request({ toolChoice: "required" }), stream);
      expect(bodies[0]?.thinking).toEqual({ type: "adaptive" });
      expect(bodies[0]?.tool_choice).toEqual({ type: "any" });
    });

    it("refuses required with manual extended thinking (budget_tokens) before auth and fetch", async () => {
      const { provider, fetch, token } = anthropic({ thinkingBudget: 2048 });
      await expect(invoke(provider, request({ toolChoice: "required" }), stream))
        .rejects.toThrow(/cannot honor toolChoice "required" while Anthropic extended thinking uses budget_tokens/);
      expect(fetch).not.toHaveBeenCalled();
      expect(token).not.toHaveBeenCalled();
    });
  });

  describe(`Anthropic ${mode} parallel tool calls`, () => {
    const cases: ReadonlyArray<readonly [string, ModelToolChoice | undefined, Record<string, unknown>]> = [
      ["no explicit choice", undefined, { type: "auto", disable_parallel_tool_use: true }],
      ["auto", "auto", { type: "auto", disable_parallel_tool_use: true }],
      ["required", "required", { type: "any", disable_parallel_tool_use: true }],
      ["a named choice", named("records.lookup"), { type: "tool", name: "records_lookup", disable_parallel_tool_use: true }]
    ];
    for (const [label, toolChoice, wire] of cases) {
      it(`false with ${label} sets disable_parallel_tool_use inside tool_choice`, async () => {
        const { provider, bodies } = anthropic();
        await invoke(provider, request({ ...(toolChoice !== undefined ? { toolChoice } : {}), parallelToolCalls: false }), stream);
        expect(bodies[0]?.tool_choice).toEqual(wire);
        expect(bodies[0]).not.toHaveProperty("disable_parallel_tool_use");
      });
    }

    it("false with none keeps tool_choice none without the flag (no tool can be called)", async () => {
      const { provider, bodies } = anthropic();
      await invoke(provider, request({ toolChoice: "none", parallelToolCalls: false }), stream);
      expect(bodies[0]?.tool_choice).toEqual({ type: "none" });
    });

    it("true or absent sends byte-identical bodies with no flag", async () => {
      const absent = anthropic();
      const enabled = anthropic();
      await invoke(absent.provider, request(), stream);
      await invoke(enabled.provider, request({ parallelToolCalls: true }), stream);
      expect(enabled.bytes).toEqual(absent.bytes);
      expect(absent.bodies[0]).not.toHaveProperty("tool_choice");
      const auto = anthropic();
      await invoke(auto.provider, request({ toolChoice: "auto", parallelToolCalls: true }), stream);
      expect(auto.bodies[0]?.tool_choice).toEqual({ type: "auto" });
    });

    it("false without tools sends no tool_choice", async () => {
      const { provider, bodies } = anthropic();
      await invoke(provider, request({ parallelToolCalls: false }, []), stream);
      expect(bodies[0]).not.toHaveProperty("tool_choice");
      expect(bodies[0]).not.toHaveProperty("tools");
    });
  });
}

describe("Bedrock Converse named tool choice", () => {
  const options = { providerId: "test", traits: bedrockModelTraits("anthropic.claude-sonnet-4-20250514-v1:0") };

  it("serializes toolConfig.toolChoice.tool.name with the Bedrock wire name", () => {
    const body = bedrockConverseBody(request({ toolChoice: named("records.lookup") }), options) as Record<string, any>;
    expect(body.toolConfig.toolChoice).toEqual({ tool: { name: "records_lookup" } });
    expect(body.toolConfig.tools[0].toolSpec.name).toBe("records_lookup");
  });

  it("uses the collision-safe Bedrock name for the selected tool", () => {
    const body = bedrockConverseBody(request({ toolChoice: named("records.lookup") }, [tool("records_lookup"), tool("records.lookup")]), options) as Record<string, any>;
    expect(body.toolConfig.toolChoice).toEqual({ tool: { name: body.toolConfig.tools[1].toolSpec.name } });
    expect(body.toolConfig.tools[1].toolSpec.name).not.toBe("records_lookup");
  });

  it("rejects an undeclared named tool", () => {
    expect(() => bedrockConverseBody(request({ toolChoice: named("missing") }), options)).toThrow(/toolChoice.*missing.*not declared/);
    expect(() => bedrockConverseBody(request({ toolChoice: named("records.lookup") }, []), options)).toThrow(/toolChoice.*not declared/);
  });

  it("refuses a named choice with Anthropic budget_tokens thinking but sends it with adaptive thinking", () => {
    const thinking = (type: string) => ({ ...options, additionalModelRequestFields: { thinking: { type, ...(type === "enabled" ? { budget_tokens: 2048 } : {}) } } });
    expect(() => bedrockConverseBody(request({ toolChoice: named("records.lookup") }), thinking("enabled")))
      .toThrow(/cannot honor named toolChoice .*records\.lookup.* budget_tokens/);
    const body = bedrockConverseBody(request({ toolChoice: named("records.lookup") }), thinking("adaptive")) as Record<string, any>;
    expect(body.toolConfig.toolChoice).toEqual({ tool: { name: "records_lookup" } });
  });

  it("refuses required (any) with Anthropic budget_tokens thinking but sends it with adaptive thinking", () => {
    const thinking = (type: string) => ({ ...options, additionalModelRequestFields: { thinking: { type, ...(type === "enabled" ? { budget_tokens: 2048 } : {}) } } });
    expect(() => bedrockConverseBody(request({ toolChoice: "required" }), thinking("enabled")))
      .toThrow(/cannot honor toolChoice "required" while Anthropic extended thinking uses budget_tokens/);
    const body = bedrockConverseBody(request({ toolChoice: "required" }), thinking("adaptive")) as Record<string, any>;
    expect(body.toolConfig.toolChoice).toEqual({ any: {} });
  });

  it("sends a named choice to an Amazon Nova model even with thinking fields (the guard is Anthropic-only)", () => {
    const nova = {
      providerId: "test",
      traits: bedrockModelTraits("us.amazon.nova-pro-v1:0"),
      additionalModelRequestFields: { thinking: { type: "enabled", budget_tokens: 2048 } }
    };
    const body = bedrockConverseBody(request({ toolChoice: named("records.lookup") }), nova) as Record<string, any>;
    expect(body.toolConfig.toolChoice).toEqual({ tool: { name: "records_lookup" } });
    expect(bedrockConverseBody(request({ toolChoice: "required" }), nova)).toMatchObject({ toolConfig: { toolChoice: { any: {} } } });
  });

  it("still refuses parallelToolCalls with tools (Converse has no such field)", () => {
    expect(() => bedrockConverseBody(request({ toolChoice: named("records.lookup"), parallelToolCalls: false }), options))
      .toThrow(/does not support.*parallelToolCalls/);
  });
});
