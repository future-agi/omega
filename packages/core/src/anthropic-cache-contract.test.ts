import { describe, expect, it } from "vitest";
import { AnthropicMessagesProvider, ProviderRegistry, withModelProviderOperationDeadline } from "./models.js";
import { modelProviderDeclaration } from "./model-provider-declaration.js";
import { createRetryingModelProvider } from "./model-retry.js";
import { OmegaRuntime } from "./runtime.js";
import { omegaAgentSpecSchema, validateAgentSpec } from "./schema.js";
import { ToolRegistry, defineTool } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, Message, ModelProvider, ModelRequest } from "./types.js";

const agent: AgentSpec = { id: "cache", name: "Cache", model: "fixture", instructions: "Help.", tools: ["noop"], sandbox: { mode: "none" } };
const hint: Message = { role: "system", content: "[BUDGET] Finish soon.", metadata: { omegaTurnHint: true } };
function fixture() {
  const bodies: any[] = [];
  const provider = new AnthropicMessagesProvider({
    id: "fixture", model: "claude-opus-5-5", authMode: "apiKey", token: () => "fixture", promptCacheTtl: false, contextManagement: false, serverTools: {},
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      if (body.stream) {
        return new Response('data: {"type":"message_start","message":{"id":"fixture","content":[],"usage":{"input_tokens":1,"output_tokens":0}}}\n\ndata: {"type":"message_stop"}\n\n');
      }
      return Response.json({ id: "fixture", content: [{ type: "text", text: "ok" }] });
    }
  });
  return { provider, bodies };
}
function request(extra: Partial<ModelRequest> = {}): ModelRequest {
  return {
    agent,
    messages: [{ role: "system", content: "Help." }, { role: "user", content: "Go." }, { role: "assistant", content: "Working." }, { role: "user", content: "Continue." }],
    tools: [{ name: "noop", description: "No-op", inputSchema: { type: "object" } }],
    modalities: ["text"], ...extra
  };
}
const marks = (body: unknown) => (JSON.stringify(body).match(/"cache_control"/g) ?? []).length;

describe("cache default composes with the newer request contract", () => {
  for (const stream of [false, true]) {
    const invoke = async (provider: ModelProvider, input: ModelRequest) => {
      if (stream) { for await (const _event of provider.stream!(input)) { /* drain */ } }
      else await provider.generate(input);
    };
    it(`${stream ? "stream" : "generate"}: default, explicit subset, empty list and agent opt-out`, async () => {
      const { provider, bodies } = fixture();
      await invoke(provider, request());
      await invoke(provider, request({ promptCache: { breakpoints: ["tools"] } }));
      await invoke(provider, request({ promptCache: { breakpoints: [] } }));
      await invoke(provider, request({ agent: { ...agent, promptCaching: false }, promptCache: { breakpoints: ["system", "tools", "lastMessage"] } }));
      expect(bodies.map(marks)).toEqual([3, 1, 0, 0]);
      expect(bodies[1].tools[0].cache_control).toEqual({ type: "ephemeral" });
    });
  }

  it("does not mutate frozen messages when skipping empty trailing text and hints", async () => {
    const { provider, bodies } = fixture();
    const messages: Message[] = [...request().messages, hint, { role: "assistant", content: "" }];
    const input = request({ messages, promptCache: { breakpoints: ["lastMessage"] } });
    const before = JSON.stringify(input);
    messages.forEach(Object.freeze);
    Object.freeze(messages);
    await provider.generate(input);
    expect(JSON.stringify(input)).toBe(before);
    expect(bodies[0].messages[2].content[0].cache_control).toEqual({ type: "ephemeral" });
    expect(marks(bodies[0])).toBe(1);
    expect(bodies[0].messages[3]).toEqual({ role: "system", content: [{ type: "text", text: hint.content }] });
  });

  it("honors prototype-held and non-enumerable agent opt-outs", async () => {
    const { provider, bodies } = fixture();
    const inherited = Object.assign(Object.create({ promptCaching: false }), agent) as AgentSpec;
    await provider.generate(request({ agent: inherited }));
    const own = { ...agent };
    Object.defineProperty(own, "promptCaching", { value: false });
    await provider.generate(request({ agent: own }));
    expect(bodies.map(marks)).toEqual([0, 0]);
  });

  it("accepts and describes the portable agent opt-out, rejecting non-booleans", () => {
    expect(validateAgentSpec({ ...agent, promptCaching: false })).toEqual({ ok: true, issues: [] });
    expect(validateAgentSpec({ ...agent, promptCaching: "false" }).issues).toContainEqual({ path: "$.promptCaching", message: "must be a boolean." });
    expect(omegaAgentSpecSchema.properties.promptCaching.type).toBe("boolean");
  });

  it("forwards keepsTurnHints through retry and deadline wrappers without inventing it", () => {
    const { provider } = fixture();
    const wrapped = withModelProviderOperationDeadline(createRetryingModelProvider(provider, {}), 10_000);
    expect(wrapped.keepsTurnHints).toBe(true);
    expect(modelProviderDeclaration({ id: "bare", supports: ["text"], async generate() { return { content: "ok" }; } })).not.toHaveProperty("keepsTurnHints");
  });
});

describe("runtime keeps only caching routes' hints in history", () => {
  for (const optOut of [false, true]) {
    it(`agent opt-out ${optOut}: budget hints ${optOut ? "remain transient" : "persist in place"}`, async () => {
      const seen: Message[][] = [];
      const provider: ModelProvider = {
        id: "fixture", supports: ["text"], keepsTurnHints: true,
        async generate(input) {
          if (input.toolChoice === "none") return { content: "Done." };
          seen.push(structuredClone(input.messages));
          return { content: "Working.", toolCalls: [{ id: `t${seen.length}`, name: "noop", arguments: {} }] };
        }
      };
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(provider),
        tools: new ToolRegistry().register(defineTool({ name: "noop", description: "No-op", inputSchema: { type: "object" }, async execute() { return { ok: true }; } })),
        trace: new InMemoryTraceSink(), maxTurns: 3
      });
      await runtime.run({ ...agent, ...(optOut ? { promptCaching: false } : {}) }, { input: "Go.", sessionId: `cache-${optOut}` });
      expect(seen).toHaveLength(3);
      const warnings = seen[2]!.filter((message) => String(message.content).includes("[BUDGET]"));
      expect(warnings).toHaveLength(optOut ? 1 : 2);
      if (!optOut) {
        expect(warnings.every((message) => message.metadata?.omegaTurnHint === true)).toBe(true);
        expect(seen[2]!.slice(0, seen[1]!.length)).toEqual(seen[1]);
      } else expect(warnings[0]!.metadata).toBeUndefined();
    });
  }
});
