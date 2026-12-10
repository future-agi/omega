import { describe, expect, it } from "vitest";
import { BedrockConverseAnswer, bedrockUsage, visibleText } from "./bedrock-converse-answer.js";
import { bedrockConverseBody, bedrockModelTraits, bedrockPromptCacheOneHour, bedrockPromptCacheSupport, type BedrockModelTraits } from "./bedrock-converse.js";
import type { Message, ModelRequest, ModelToolSchema } from "./types.js";

const CLAUDE = bedrockModelTraits("anthropic.claude-sonnet-4-5-20250929-v1:0");
const weather: ModelToolSchema = {
  name: "weather.today",
  description: "Today's forecast for a city.",
  inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] }
};

function request(messages: Message[], extra: Partial<ModelRequest> = {}): ModelRequest {
  return {
    agent: { id: "a", name: "A", instructions: "", model: "bedrock:x" } as ModelRequest["agent"],
    messages,
    tools: [weather],
    modalities: ["text"],
    ...extra
  };
}

const body = (req: ModelRequest, traits: BedrockModelTraits = CLAUDE, extra = {}) =>
  bedrockConverseBody(req, { providerId: "bedrock:x", traits, ...extra }) as Record<string, any>;

const toolTurn: Message[] = [
  { role: "system", content: "Be brief." },
  { role: "user", content: "Weather in Lisbon and Porto?" },
  {
    role: "assistant",
    content: "",
    toolCalls: [
      { id: "tooluse_1", name: "weather.today", arguments: { city: "Lisbon" } },
      { id: "tooluse_2", name: "weather.today", arguments: { city: "Porto" } }
    ]
  },
  { role: "tool", toolCallId: "tooluse_1", name: "weather.today", content: "{\"forecast\":\"sunny\"}" },
  { role: "tool", toolCallId: "tooluse_2", name: "weather.today", content: "{\"forecast\":\"rain\"}" },
  { role: "user", content: "And tomorrow?" }
];

describe("bedrockModelTraits", () => {
  it("reads the family from model ids, inference profiles and ARNs", () => {
    expect(bedrockModelTraits("us.anthropic.claude-sonnet-4-5-20250929-v1:0").family).toBe("anthropic");
    expect(bedrockModelTraits("global.anthropic.claude-sonnet-4-5-20250929-v1:0").family).toBe("anthropic");
    expect(bedrockModelTraits("arn:aws:bedrock:us-east-1::foundation-model/amazon.nova-pro-v1:0").family).toBe("amazon-nova");
    expect(bedrockModelTraits("arn:aws:bedrock:us-east-1:123:inference-profile/eu.meta.llama3-2-3b-instruct-v1:0"))
      .toEqual({ family: "meta", streamingToolUse: false, systemPrompt: true });
    expect(bedrockModelTraits("mistral.mistral-large-2407-v1:0")).toEqual({ family: "mistral", streamingToolUse: false, systemPrompt: true });
    expect(bedrockModelTraits("mistral.mistral-7b-instruct-v0:2").systemPrompt).toBe(false);
    expect(bedrockModelTraits("apac.amazon.nova-lite-v1:0")).toEqual({ family: "amazon-nova", streamingToolUse: true, systemPrompt: true });
    expect(bedrockModelTraits("arn:aws:bedrock:us-east-1:123:application-inference-profile/abc123").family).toBe("other");
  });
});

describe("bedrockConverseBody", () => {
  it("sends system, alternating roles, tool specs with Converse-legal names and the inference config", () => {
    const sent = body(request(toolTurn, { temperature: 0.2, maxOutputTokens: 512 }), CLAUDE, { maxTokens: 4096 });
    expect(sent.system).toEqual([{ text: "Be brief." }]);
    expect(sent.inferenceConfig).toEqual({ maxTokens: 512, temperature: 0.2 });
    expect(sent.toolConfig).toEqual({
      tools: [{ toolSpec: { name: "weather_today", description: "Today's forecast for a city.", inputSchema: { json: weather.inputSchema } } }]
    });
    expect(sent.messages).toEqual([
      { role: "user", content: [{ text: "Weather in Lisbon and Porto?" }] },
      {
        role: "assistant",
        content: [
          { toolUse: { toolUseId: "tooluse_1", name: "weather_today", input: { city: "Lisbon" } } },
          { toolUse: { toolUseId: "tooluse_2", name: "weather_today", input: { city: "Porto" } } }
        ]
      },
      {
        role: "user",
        content: [
          { toolResult: { toolUseId: "tooluse_1", content: [{ text: "{\"forecast\":\"sunny\"}" }] } },
          { toolResult: { toolUseId: "tooluse_2", content: [{ text: "{\"forecast\":\"rain\"}" }] } },
          { text: "And tomorrow?" }
        ]
      }
    ]);
    expect(sent).not.toHaveProperty("additionalModelRequestFields");
  });

  it("maps tool choice: auto, required as any, none keeping the tools only when the history needs them", () => {
    const first: Message[] = [{ role: "user", content: "hi" }];
    expect(body(request(first, { toolChoice: "auto" })).toolConfig.toolChoice).toEqual({ auto: {} });
    expect(body(request(first, { toolChoice: "required" })).toolConfig.toolChoice).toEqual({ any: {} });
    expect(body(request(first, { toolChoice: "none" }))).not.toHaveProperty("toolConfig");
    const finalTurn = body(request(toolTurn, { toolChoice: "none" }));
    expect(finalTurn.toolConfig.tools).toHaveLength(1);
    expect(finalTurn.toolConfig).not.toHaveProperty("toolChoice");
    expect(() => body(request(first, { toolChoice: "required", tools: [] }))).toThrow(/without a declared tool/);
  });

  it("turns the tool history into text when the request declares no tools", () => {
    const sent = body(request(toolTurn, { tools: [] }));
    expect(sent).not.toHaveProperty("toolConfig");
    expect(JSON.stringify(sent.messages)).not.toMatch(/toolUse|toolResult/);
    expect(sent.messages[1]).toEqual({
      role: "assistant",
      content: [
        { text: "Called tool weather.today (call tooluse_1) with {\"city\":\"Lisbon\"}" },
        { text: "Called tool weather.today (call tooluse_2) with {\"city\":\"Porto\"}" }
      ]
    });
  });

  it("sends images and documents as bytes or S3 locations, and refuses what Converse cannot take", () => {
    const sent = body(request([{
      role: "user",
      content: [
        { type: "text", text: "Compare" },
        { type: "image", mimeType: "image/jpeg", data: "/9j/AAAA" },
        { type: "image", data: "iVBORw0KGgo" },
        { type: "image", mimeType: "image/png", url: "s3://bucket/chart.png" },
        { type: "file", mimeType: "application/pdf", data: "JVBERi0=", metadata: { name: "Q3 report.v2.pdf" } },
        { type: "file", mimeType: "text/plain", data: "aGk=" }
      ]
    }]));
    expect(sent.messages[0].content).toEqual([
      { text: "Compare" },
      { image: { format: "jpeg", source: { bytes: "/9j/AAAA" } } },
      { image: { format: "png", source: { bytes: "iVBORw0KGgo" } } },
      { image: { format: "png", source: { s3Location: { uri: "s3://bucket/chart.png" } } } },
      { document: { format: "pdf", name: "Q3 report-v2 (1)", source: { bytes: "JVBERi0=" } } },
      { document: { format: "txt", name: "document (2)", source: { bytes: "aGk=" } } }
    ]);
    const refused = (part: Message["content"]) => () => body(request([{ role: "user", content: part }]));
    expect(refused([{ type: "image", mimeType: "image/png", url: "https://example.com/a.png" }])).toThrow(/bytes \(data\) or an s3:\/\/ location/);
    expect(refused([{ type: "image", mimeType: "image/tiff", data: "SUkq" }])).toThrow(/png, jpeg, gif or webp/);
    expect(refused([{ type: "file", mimeType: "application/zip", data: "UEs=" }])).toThrow(/pdf, csv, doc/);
  });

  it("passes a tool's image back inside the tool result", () => {
    const sent = body(request([
      { role: "user", content: "Look" },
      { role: "assistant", content: "", toolCalls: [{ id: "t1", name: "weather.today", arguments: {} }] },
      { role: "tool", toolCallId: "t1", content: [{ type: "text", text: "chart:" }, { type: "image", mimeType: "image/png", data: "iVBOR" }] }
    ]));
    expect(sent.messages[2].content[0]).toEqual({
      toolResult: { toolUseId: "t1", content: [{ text: "chart:" }, { image: { format: "png", source: { bytes: "iVBOR" } } }] }
    });
  });

  it("puts the system text in the first user turn for models without system prompts", () => {
    const sent = body(request(toolTurn.slice(0, 2), { tools: [] }), bedrockModelTraits("mistral.mixtral-8x7b-instruct-v0:1"));
    expect(sent).not.toHaveProperty("system");
    expect(sent.messages[0].content).toEqual([{ text: "Be brief." }, { text: "Weather in Lisbon and Porto?" }]);
  });

  it("passes model fields through, and leaves the temperature out while Claude thinks", () => {
    const thinking = { thinking: { type: "enabled", budget_tokens: 2048 } };
    const sent = body(request(toolTurn, { temperature: 0.5 }), CLAUDE, { additionalModelRequestFields: thinking });
    expect(sent.additionalModelRequestFields).toEqual(thinking);
    expect(sent).not.toHaveProperty("inferenceConfig");
    const nova = body(request(toolTurn, { temperature: 0.5 }), bedrockModelTraits("amazon.nova-pro-v1:0"), { additionalModelRequestFields: thinking });
    expect(nova.inferenceConfig).toEqual({ temperature: 0.5 });
    expect(() => body(request(toolTurn, { maxOutputTokens: 0 }))).toThrow(/positive safe integer/);
  });

  it("replays thinking blocks first in the assistant turn that called tools", () => {
    const reasoning = [{ reasoningText: { text: "Check both cities.", signature: "sig-1" } }, { redactedContent: "b64" }];
    const sent = body(request([
      { role: "user", content: "hi" },
      { role: "assistant", content: "", toolCalls: [{ id: "t1", name: "weather.today", arguments: {}, providerMetadata: { bedrock: { reasoning } } }] },
      { role: "tool", toolCallId: "t1", content: "ok" }
    ]));
    expect(sent.messages[1].content).toEqual([
      { reasoningContent: reasoning[0] },
      { reasoningContent: reasoning[1] },
      { toolUse: { toolUseId: "t1", name: "weather_today", input: {} } }
    ]);
  });
});

describe("BedrockConverseAnswer", () => {
  const reverse = new Map([["weather_today", "weather.today"]]);

  it("reads a whole Converse response: text, tool calls, thinking and usage with cache tokens", () => {
    const answer = new BedrockConverseAnswer(reverse);
    answer.acceptResponse({
      output: {
        message: {
          role: "assistant",
          content: [
            { reasoningContent: { reasoningText: { text: "Need the tool.", signature: "sig" } } },
            { text: "Checking." },
            { toolUse: { toolUseId: "tooluse_9", name: "weather_today", input: { city: "Lisbon" } } }
          ]
        }
      },
      stopReason: "tool_use",
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 45, cacheReadInputTokens: 20, cacheWriteInputTokens: 10 },
      metrics: { latencyMs: 321 }
    });
    expect(answer.toResponse()).toEqual({
      content: "Checking.",
      toolCalls: [{
        id: "tooluse_9",
        name: "weather.today",
        arguments: { city: "Lisbon" },
        providerMetadata: { bedrock: { reasoning: [{ reasoningText: { text: "Need the tool.", signature: "sig" } }] } }
      }],
      usage: { inputTokens: 40, outputTokens: 5, totalTokens: 45, cacheReadInputTokens: 20, cacheWriteInputTokens: 10 },
      raw: { provider: "bedrock", api: "bedrock.converse", stopReason: "tool_use", latencyMs: 321 }
    });
  });

  it("assembles streamed text, tool input fragments and thinking, and reports a guardrail as a decline", () => {
    const answer = new BedrockConverseAnswer(reverse);
    const seen = [
      answer.acceptEvent("messageStart", { role: "assistant" }),
      answer.acceptEvent("contentBlockDelta", { contentBlockIndex: 0, delta: { reasoningContent: { text: "Hmm" } } }),
      answer.acceptEvent("contentBlockDelta", { contentBlockIndex: 0, delta: { reasoningContent: { signature: "s" } } }),
      answer.acceptEvent("contentBlockDelta", { contentBlockIndex: 1, delta: { text: "Let me " } }),
      answer.acceptEvent("contentBlockDelta", { contentBlockIndex: 1, delta: { text: "check." } }),
      answer.acceptEvent("contentBlockStart", { contentBlockIndex: 2, start: { toolUse: { toolUseId: "t", name: "weather_today" } } }),
      answer.acceptEvent("contentBlockDelta", { contentBlockIndex: 2, delta: { toolUse: { input: "{\"city\":" } } }),
      answer.acceptEvent("contentBlockDelta", { contentBlockIndex: 2, delta: { toolUse: { input: "\"Porto\"}" } } }),
      answer.acceptEvent("contentBlockStop", { contentBlockIndex: 2 }),
      answer.acceptEvent("messageStop", { stopReason: "guardrail_intervened" }),
      answer.acceptEvent("metadata", { usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 } })
    ];
    expect(seen.flatMap((entry) => entry.deltas)).toEqual(["Let me ", "check."]);
    expect(seen.flatMap((entry) => entry.reasoning)).toEqual(["Hmm"]);
    const response = answer.toResponse();
    expect(response.content).toBe("Let me check.");
    expect(response.toolCalls).toEqual([{
      id: "t",
      name: "weather.today",
      arguments: { city: "Porto" },
      providerMetadata: { bedrock: { reasoning: [{ reasoningText: { text: "Hmm", signature: "s" } }] } }
    }]);
    expect(response.decline).toEqual({ kind: "content_blocked", providerReason: "guardrail_intervened" });
    expect(response.usage).toEqual({ inputTokens: 3, outputTokens: 4, totalTokens: 7 });
  });

  it("reads no usage from an empty or malformed report", () => {
    expect(bedrockUsage(undefined)).toBeUndefined();
    expect(bedrockUsage({ inputTokens: -1, outputTokens: "2" })).toBeUndefined();
  });
});

describe("Nova <thinking> tags are the model's reasoning, never the answer", () => {
  const whole = (text: string) => {
    const answer = new BedrockConverseAnswer(new Map());
    answer.acceptResponse({ output: { message: { role: "assistant", content: [{ text }] } }, stopReason: "end_turn" });
    return answer.toResponse();
  };

  it("a whole response keeps only the answer after the thinking block", () => {
    expect(whole("<thinking>The user asks about France.</thinking>\n\nParis is the capital of France.").content).toBe("Paris is the capital of France.");
    expect(whole("<thinking>a</thinking><thinking>b</thinking>Paris").content).toBe("Paris");
    expect(whole("Paris <thinking>not leading</thinking> stays").content).toBe("Paris <thinking>not leading</thinking> stays");
    expect(whole("  <div>html answer</div>").content).toBe("  <div>html answer</div>");
  });

  it("a turn that is only thinking is not an answer", () => {
    expect(() => whole("<thinking>I should answer but did not.</thinking>")).toThrow(/only a <thinking> block/);
    expect(() => whole("<thinking>never closed")).toThrow(/only a <thinking> block/);
  });

  it("a thinking-only turn that calls a tool is a tool turn, not an error", () => {
    const answer = new BedrockConverseAnswer(new Map());
    answer.acceptResponse({
      output: { message: { role: "assistant", content: [{ text: "<thinking>use it</thinking>" }, { toolUse: { toolUseId: "t", name: "x", input: {} } }] } },
      stopReason: "tool_use"
    });
    const response = answer.toResponse();
    expect(response.content).toBe("");
    expect(response.toolCalls).toHaveLength(1);
  });

  it("a stream shows the user the answer only, however the deltas are cut", () => {
    const text = "<thinking>Paris, surely.</thinking>\n\nParis is the capital.";
    for (let cut = 1; cut < text.length; cut += 1) {
      const answer = new BedrockConverseAnswer(new Map());
      const shown: string[] = [];
      for (const part of [text.slice(0, cut), text.slice(cut)]) {
        shown.push(...answer.acceptEvent("contentBlockDelta", { contentBlockIndex: 0, delta: { text: part } }).deltas);
      }
      expect(shown.join(""), `cut ${cut}`).toBe("Paris is the capital.");
      expect(answer.toResponse().content, `cut ${cut}`).toBe("Paris is the capital.");
    }
  });

  it("plain text streams through untouched", () => {
    const answer = new BedrockConverseAnswer(new Map());
    const shown = ["Hel", "lo ", "<b>x</b>"].flatMap((part) => answer.acceptEvent("contentBlockDelta", { contentBlockIndex: 0, delta: { text: part } }).deltas);
    expect(shown.join("")).toBe("Hello <b>x</b>");
  });

  it("visibleText never lengthens its input", () => {
    for (const text of ["", "<", "<think", "<thinking>", "<thinking></thinking>", "x<thinking>y</thinking>", "<thinking>a</thinking> b"]) {
      expect(visibleText(text).length).toBeLessThanOrEqual(text.length);
    }
  });
});

describe("Bedrock prompt caching", () => {
  const POINT = { cachePoint: { type: "default" } };
  const NOVA_ID = "amazon.nova-pro-v1:0";
  const CLAUDE_ID = "anthropic.claude-sonnet-4-5-20250929-v1:0";
  const PROFILE_ARN = "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc123";

  /** The body for `modelId`, with the cache support its id reads as and the given provider options. */
  const cachedBody = (req: ModelRequest, modelId: string, extra: Record<string, unknown> = {}) =>
    body(req, bedrockModelTraits(modelId), { promptCacheSupport: bedrockPromptCacheSupport(modelId), ...extra });
  const pointCount = (value: unknown): number => JSON.stringify(value).split("cachePoint").length - 1;
  const agentLoop = request([{ role: "system", content: "Be brief." }, { role: "user", content: "Weather?" }]);
  const toolless = request([{ role: "system", content: "Be brief." }, { role: "user", content: "Hello" }], { tools: [] });

  it("promptCaching true puts one cachePoint after the system text, after the last tool and at the end of the last message on Claude", () => {
    const sent = cachedBody(request(toolTurn), CLAUDE_ID, { promptCaching: true });
    expect(sent.system).toEqual([{ text: "Be brief." }, POINT]);
    expect(sent.toolConfig.tools.at(-1)).toEqual(POINT);
    expect(sent.toolConfig.tools).toHaveLength(2);
    expect(sent.messages.at(-1).content.at(-1)).toEqual(POINT);
    expect(sent.messages.at(-1).content.at(-2)).toEqual({ text: "And tomorrow?" });
    expect(pointCount(sent)).toBe(3);
  });

  it("by default a single tool-less call carries no cachePoint and an agent-loop request carries three", () => {
    expect(pointCount(cachedBody(toolless, CLAUDE_ID))).toBe(0);
    expect(pointCount(cachedBody(agentLoop, CLAUDE_ID))).toBe(3);
    expect(pointCount(cachedBody(toolless, CLAUDE_ID, { promptCaching: true }))).toBe(2);
    const withAssistant = request([...toolless.messages, { role: "assistant", content: "Hi" }, { role: "user", content: "More" }], { tools: [] });
    expect(pointCount(cachedBody(withAssistant, CLAUDE_ID))).toBe(2);
    expect(pointCount(cachedBody(agentLoop, CLAUDE_ID, { promptCaching: false }))).toBe(0);
  });

  it("breakpoints [\"system\"] marks only the system text, and [] turns off the provider default", () => {
    const only = cachedBody({ ...agentLoop, promptCache: { breakpoints: ["system"] } }, CLAUDE_ID);
    expect(only.system).toEqual([{ text: "Be brief." }, POINT]);
    expect(pointCount(only)).toBe(1);
    expect(pointCount(cachedBody(agentLoop, CLAUDE_ID, { promptCaching: true }))).toBe(3);
    expect(pointCount(cachedBody({ ...agentLoop, promptCache: { breakpoints: [] } }, CLAUDE_ID, { promptCaching: true }))).toBe(0);
    expect(() => cachedBody({ ...agentLoop, promptCache: { breakpoints: ["bogus"] as never } }, CLAUDE_ID)).toThrow(/promptCache.breakpoints/);
  });

  it("the agent's promptCaching false sends no cachePoint even with requested breakpoints", () => {
    const off = { ...agentLoop.agent, promptCaching: false } as ModelRequest["agent"];
    const requested = { promptCache: { breakpoints: ["system", "tools", "lastMessage"] as const } };
    expect(pointCount(cachedBody({ ...agentLoop, ...requested }, CLAUDE_ID))).toBe(3);
    expect(pointCount(cachedBody({ ...agentLoop, ...requested, agent: off }, CLAUDE_ID, { promptCaching: true }))).toBe(0);
  });

  it("Nova gets system and message points, none on tools and none on a message holding tool results", () => {
    const sent = cachedBody(request(toolTurn), NOVA_ID, { promptCaching: true });
    expect(sent.system).toEqual([{ text: "Be brief." }, POINT]);
    expect(pointCount(sent.toolConfig)).toBe(0);
    // The last message holds tool results, so the point goes on the last user message without one.
    expect(sent.messages[0].content.at(-1)).toEqual(POINT);
    expect(pointCount(sent.messages.slice(1))).toBe(0);
    expect(pointCount(sent)).toBe(2);
    // With no such message at all, no message point is sent.
    const onlyResults = request([
      { role: "assistant", content: "", toolCalls: [{ id: "t1", name: "weather.today", arguments: {} }] },
      { role: "tool", toolCallId: "t1", name: "weather.today", content: "ok" }
    ]);
    expect(pointCount(cachedBody(onlyResults, NOVA_ID, { promptCaching: true }).messages)).toBe(0);
    expect(pointCount(cachedBody(onlyResults, CLAUDE_ID, { promptCaching: true }).messages)).toBe(1);
  });

  it("a model without Bedrock prompt caching sends no cachePoint whatever the options", () => {
    for (const id of ["meta.llama3-2-3b-instruct-v1:0", "mistral.mistral-large-2407-v1:0", "anthropic.claude-3-haiku-20240307-v1:0", "anthropic.claude-3-opus-20240229-v1:0", "cohere.command-r-v1:0"]) {
      expect(bedrockPromptCacheSupport(id), id).toBe("none");
      const sent = cachedBody({ ...agentLoop, promptCache: { breakpoints: ["system", "tools", "lastMessage"] } }, id, { promptCaching: true });
      expect(pointCount(sent), id).toBe(0);
    }
    expect(pointCount(cachedBody(agentLoop, CLAUDE_ID, { promptCaching: true }))).toBe(3);
    expect(bedrockPromptCacheSupport(`us.${CLAUDE_ID}`)).toBe("claude");
    expect(bedrockPromptCacheSupport("anthropic.claude-3-7-sonnet-20250219-v1:0")).toBe("claude");
    expect(bedrockPromptCacheSupport("anthropic.claude-3-5-haiku-20241022-v1:0")).toBe("claude");
    expect(bedrockPromptCacheSupport("anthropic.claude-3-5-sonnet-20241022-v2:0")).toBe("claude");
    expect(bedrockPromptCacheSupport("anthropic.claude-3-5-sonnet-20240620-v1:0")).toBe("none");
    expect(bedrockPromptCacheSupport("eu.amazon.nova-2-lite-v1:0")).toBe("nova");
    expect(bedrockPromptCacheSupport("amazon.nova-premier-v1:0")).toBe("none");
  });

  it("an application inference profile ARN is marked only for promptCaching true or requested breakpoints", () => {
    expect(bedrockPromptCacheSupport(PROFILE_ARN)).toBe("unknown");
    expect(pointCount(cachedBody(agentLoop, PROFILE_ARN))).toBe(0);
    expect(pointCount(cachedBody(agentLoop, PROFILE_ARN, { promptCaching: false }))).toBe(0);
    expect(pointCount(cachedBody(agentLoop, PROFILE_ARN, { promptCaching: true }))).toBe(3);
    expect(pointCount(cachedBody({ ...agentLoop, promptCache: { breakpoints: ["system"] } }, PROFILE_ARN))).toBe(1);
    expect(bedrockPromptCacheSupport(`arn:aws:bedrock:us-east-1::foundation-model/${CLAUDE_ID}`)).toBe("claude");
  });

  it("promptCacheTtl 1h adds ttl to every cachePoint, and 5m or unset sends no ttl", () => {
    const hour = cachedBody(request(toolTurn), CLAUDE_ID, { promptCaching: true, promptCacheTtl: "1h" });
    expect(pointCount(hour)).toBe(3);
    expect(JSON.stringify(hour).split('{"type":"default","ttl":"1h"}').length - 1).toBe(3);
    for (const ttl of ["5m", undefined]) {
      const sent = cachedBody(request(toolTurn), CLAUDE_ID, { promptCaching: true, ...(ttl !== undefined ? { promptCacheTtl: ttl } : {}) });
      expect(pointCount(sent)).toBe(3);
      expect(JSON.stringify(sent)).not.toContain("ttl");
    }
  });

  it("bedrockPromptCacheOneHour is true for Claude Opus, Sonnet and Haiku 4.5 and later, and false for the five-minute Claude models, Nova and others", () => {
    for (const id of [CLAUDE_ID, `us.${CLAUDE_ID}`, "anthropic.claude-haiku-4-5-20251001-v1:0", "anthropic.claude-opus-4-5-20251101-v1:0", "anthropic.claude-opus-4-6-v1", "anthropic.claude-sonnet-4-6", "anthropic.claude-opus-4-8", "anthropic.claude-opus-5", "anthropic.claude-sonnet-5-5", "anthropic.claude-fable-5-1"]) {
      expect(bedrockPromptCacheOneHour(id), id).toBe(true);
    }
    for (const id of ["anthropic.claude-3-5-haiku-20241022-v1:0", "anthropic.claude-3-5-sonnet-20241022-v2:0", "anthropic.claude-3-7-sonnet-20250219-v1:0", "us.anthropic.claude-opus-4-20250514-v1:0", "anthropic.claude-opus-4-1-20250805-v1:0", "anthropic.claude-sonnet-4-20250514-v1:0", NOVA_ID, PROFILE_ARN, "meta.llama3-2-3b-instruct-v1:0"]) {
      expect(bedrockPromptCacheOneHour(id), id).toBe(false);
    }
  });

  it("a model without Bedrock prompt caching ignores a malformed promptCache.breakpoints list, as before caching", () => {
    const bad = { ...agentLoop, promptCache: { breakpoints: ["bogus"] as never } };
    expect(pointCount(cachedBody(bad, "meta.llama3-2-3b-instruct-v1:0"))).toBe(0);
    expect(() => cachedBody(bad, CLAUDE_ID)).toThrow(/promptCache.breakpoints/);
  });

  it("cache marking does not mutate the caller's messages or tools", () => {
    const req = request(toolTurn);
    const before = JSON.stringify(req);
    expect(pointCount(cachedBody(req, CLAUDE_ID, { promptCaching: true }))).toBe(3);
    expect(JSON.stringify(req)).toBe(before);
    expect(pointCount(req)).toBe(0);
  });

  it("usage reports cacheReadInputTokens and cacheWriteInputTokens inside inputTokens", () => {
    expect(bedrockUsage({ inputTokens: 10, outputTokens: 5, totalTokens: 45, cacheReadInputTokens: 20, cacheWriteInputTokens: 10 })).toEqual({
      inputTokens: 40, outputTokens: 5, totalTokens: 45, cacheReadInputTokens: 20, cacheWriteInputTokens: 10
    });
    expect(bedrockUsage({ inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 20 })).toEqual({
      inputTokens: 30, outputTokens: 5, cacheReadInputTokens: 20
    });
    expect(bedrockUsage({ inputTokens: 10, outputTokens: 5 })).toEqual({ inputTokens: 10, outputTokens: 5 });
  });
});
