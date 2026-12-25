import { describe, expect, it } from "vitest";
import { agent, createOmega, InMemoryTraceSink } from "./index.js";
import {
  anthropicRefusesForcedTool,
  anthropicRefusesSampling,
  anthropicThinksByDefault,
} from "./anthropic-model-refusals.js";
import { AnthropicMessagesProvider } from "./models.js";
import type { JsonObject, ModelRequest } from "./types.js";

const LOOK = {
  name: "look",
  description: "Looks",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  execute: () => ({ n: 7 }),
};
type Reply = readonly JsonObject[];
const text = (value: string): Reply => [{ type: "text", text: value }];
const call = (name: string): Reply => [{ type: "tool_use", id: "t1", name, input: {} }];

/** An API that refuses what the newest models refuse, and else answers with `replies` in turn. */
function claude(model: string, replies: readonly Reply[] = [text("ok")], options: object = {}) {
  const bodies: JsonObject[] = [];
  const fetch = (async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as JsonObject;
    bodies.push(body);
    const refused =
      body.temperature !== undefined ||
      body.top_p !== undefined ||
      body.top_k !== undefined ||
      (body.thinking as JsonObject | undefined)?.type === "enabled" ||
      ["any", "tool"].includes(String((body.tool_choice as JsonObject | undefined)?.type));
    if (refused)
      return Response.json(
        { type: "error", error: { type: "invalid_request_error", message: "refused" } },
        { status: 400 },
      );
    const content = replies[Math.min(bodies.length, replies.length) - 1]!;
    const message = {
      id: "m",
      type: "message",
      role: "assistant",
      content,
      stop_reason: content[0]!.type === "tool_use" ? "tool_use" : "end_turn",
      usage: { input_tokens: 1, output_tokens: 1 },
    };
    if (body.stream !== true) return Response.json(message);
    const events: JsonObject[] = [
      { type: "message_start", message: { ...message, content: [], stop_reason: null } },
      ...content.flatMap((block, index): JsonObject[] => [
        {
          type: "content_block_start",
          index,
          content_block: block.type === "text" ? { type: "text", text: "" } : block,
        },
        ...(block.type === "text"
          ? [
              {
                type: "content_block_delta",
                index,
                delta: { type: "text_delta", text: block.text! },
              },
            ]
          : []),
        { type: "content_block_stop", index },
      ]),
      {
        type: "message_delta",
        delta: { stop_reason: message.stop_reason },
        usage: { output_tokens: 1 },
      },
      { type: "message_stop" },
    ];
    return new Response(
      events
        .map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`)
        .join(""),
      { headers: { "content-type": "text/event-stream" } },
    );
  }) as typeof globalThis.fetch;
  return {
    bodies,
    provider: new AnthropicMessagesProvider({
      id: "anthropic:c",
      model,
      token: async () => "k",
      authMode: "api-key",
      fetch,
      ...options,
    }),
  };
}
const request = (extra: object = {}): ModelRequest =>
  ({
    agent: { name: "a", instructions: "", model: "m" },
    messages: [{ role: "user", content: "go" }],
    tools: [LOOK],
    modalities: ["text"],
    ...extra,
  }) as unknown as ModelRequest;
async function last(events: AsyncIterable<{ kind: string; response?: unknown }>): Promise<unknown> {
  let response: unknown;
  for await (const event of events)
    if (event.kind === "model.stream.completed") response = event.response;
  return response;
}

describe("which Claude models refuse a setting", () => {
  it.each([
    ["claude-opus-5-6", true, true],
    ["claude-sonnet-5-6", true, true],
    ["claude-opus-5-5", true, true],
    ["claude-sonnet-5-5", true, true],
    ["claude-fable-5-2", true, true],
    ["claude-mythos-5-1", true, true],
    ["claude-fable-5", true, false],
    ["claude-haiku-5-5", true, false],
    ["claude-opus-5", true, false],
    ["claude-sonnet-5", true, false],
    ["claude-opus-4-8", true, false],
    ["claude-opus-4-7", true, false],
    ["claude-opus-4-6", false, false],
    ["claude-sonnet-4-5-20250929", false, false],
    ["claude-haiku-4-5", false, false],
    ["us.anthropic.claude-opus-5-6-v1:0", true, true],
    [
      "arn:aws:bedrock:us-east-1:1:inference-profile/us.anthropic.claude-sonnet-5-6-v1:0",
      true,
      true,
    ],
    ["claude-opus-5-6@20260401", true, true],
    ["anthropic/claude-opus-5.6", true, true],
    ["claude-opus-4-70", false, false],
    ["claude-opus-5-60", true, false],
    ["my-model", false, false],
  ])("%s: sampling %s, forced tool %s", (model, sampling, forced) => {
    expect([anthropicRefusesSampling(model), anthropicRefusesForcedTool(model)]).toEqual([
      sampling,
      forced,
    ]);
  });
});

describe("a forced tool on a model that takes none", () => {
  const named = { type: "tool", name: "look" } as const;
  it.each([["required"], [named]])(
    "is offered (%j), and a reply without a call says so",
    async (toolChoice) => {
      const { bodies, provider } = claude("claude-opus-5-6");
      expect(await provider.generate(request({ toolChoice }))).toMatchObject({
        content: "ok",
        metadata: { toolChoiceNotMet: toolChoice },
      });
      expect(
        await last(provider.stream(request({ toolChoice, parallelToolCalls: false }))),
      ).toMatchObject({ content: "ok", metadata: { toolChoiceNotMet: toolChoice } });
      expect(bodies.map((body) => body.tool_choice)).toEqual([
        { type: "auto" },
        { type: "auto", disable_parallel_tool_use: true },
      ]);
    },
  );

  it("is met by a call of that tool", async () => {
    const { provider } = claude("claude-opus-5-6", [call("look")]);
    for (const toolChoice of ["required", named])
      expect((await provider.generate(request({ toolChoice }))).metadata ?? {}).not.toHaveProperty(
        "toolChoiceNotMet",
      );
  });

  it("is still forced on a model that takes it", async () => {
    const { bodies, provider } = claude("claude-opus-5");
    await provider.generate(request({ toolChoice: "required" })).catch(() => {});
    expect(bodies[0]!.tool_choice).toEqual({ type: "any" });
  });

  it.each([
    ["off", "required", [text("no")], true],
    ["auto", "required", [text("no")], true],
    ["auto", named, [text("no")], true],
    ["off", "required", [call("look"), text("7")], false],
    ["auto", "required", [call("look"), text("7")], false],
  ])(
    "is told on the run's result (streaming %s, %j)",
    async (streaming, initialToolChoice, replies, unmet) => {
      const { provider } = claude("claude-opus-5-6", replies as Reply[]);
      const spec = agent({
        id: "a",
        name: "A",
        instructions: "Answer.",
        model: "anthropic:c",
        tools: ["look"],
      });
      const omega = createOmega({
        streaming,
        maxTurns: 3,
        providers: [provider],
        tools: [LOOK],
        agents: [spec],
      } as never);
      const result = await omega.runtime.run(omega.getAgent("a"), { input: "go" }, {
        initialToolChoice,
      } as never);
      expect((result.metadata as JsonObject | undefined)?.toolChoiceNotMet).toEqual(
        unmet ? initialToolChoice : undefined,
      );
    },
  );
});

/** What the trace says that a run's request left out. */
async function notSent(
  provider: AnthropicMessagesProvider,
  spec: object,
  settings: object = {},
): Promise<unknown> {
  const trace = new InMemoryTraceSink();
  const omega = createOmega({
    streaming: "off",
    trace,
    providers: [provider],
    agents: [agent({ id: "a", name: "A", instructions: "Answer.", model: "anthropic:c", ...spec })],
  } as never);
  await omega.runtime.run(omega.getAgent("a"), { input: "go" }, settings);
  return (
    trace.events.find((event) => event.kind === "model.requested")!.data.appliedDefaults as
      | JsonObject
      | undefined
  )?.notSent;
}

describe("sampling settings on a model that takes none", () => {
  it.each([[{}], [{ thinkingEffort: "medium" }]])(
    "are left out (provider options %j)",
    async (options) => {
      const { bodies, provider } = claude("claude-sonnet-5-6", undefined, { topK: 40, ...options });
      await expect(
        provider.generate(request({ temperature: 0, topP: 0.5 })),
      ).resolves.toMatchObject({ content: "ok" });
      await expect(
        last(provider.stream(request({ temperature: 0, topP: 0.5 }))),
      ).resolves.toMatchObject({ content: "ok" });
      for (const body of bodies)
        for (const key of ["temperature", "top_p", "top_k"]) expect(body).not.toHaveProperty(key);
    },
  );

  it("still go to a model that takes them", async () => {
    const { bodies, provider } = claude("claude-sonnet-4-5", undefined, { topK: 40 });
    await provider.generate(request({ temperature: 0, topP: 0.5 })).catch(() => {});
    expect(bodies[0]).toMatchObject({ temperature: 0, top_p: 0.5, top_k: 40 });
  });

  it("are named in the trace when the caller set them", async () => {
    expect(await notSent(claude("claude-opus-5-6").provider, { temperature: 0.2 })).toEqual([
      "temperature",
    ]);
    expect(await notSent(claude("claude-opus-5-6").provider, {})).toBeUndefined();
  });
});

describe("a thinking budget on a model that takes none", () => {
  it.each([
    [{ thinkingBudget: 40_000 }, {}],
    [{}, { thinkingBudget: 40_000 }],
  ])(
    "becomes adaptive thinking with the same room (provider %j, request %j)",
    async (options, extra) => {
      const { bodies, provider } = claude("claude-opus-5-6", undefined, options);
      await expect(
        provider.generate(request({ ...extra, toolChoice: "required" })),
      ).resolves.toMatchObject({ content: "ok" });
      expect(bodies[0]!.thinking).toMatchObject({ type: "adaptive" });
      expect(bodies[0]!.thinking).not.toHaveProperty("budget_tokens");
      expect(bodies[0]!.max_tokens).toBe(48_192);
      expect(bodies[0]!.output_config).toBeUndefined();
    },
  );

  it("does not stop a request with a smaller output limit", async () => {
    const { bodies, provider } = claude("claude-opus-5-6", undefined, { thinkingBudget: 4096 });
    await expect(provider.generate(request({ maxOutputTokens: 2000 }))).resolves.toMatchObject({
      content: "ok",
    });
    expect(bodies[0]!.max_tokens).toBe(2000);
  });

  it("is named in the trace, and still sent to a model that takes it", async () => {
    expect(
      await notSent(claude("claude-opus-5-6", undefined, { thinkingBudget: 4096 }).provider, {}),
    ).toEqual(["thinkingBudget"]);
    expect(
      await notSent(claude("claude-opus-5-6", undefined, { thinkingEffort: "low" }).provider, {}),
    ).toBeUndefined();
    const { bodies, provider } = claude("claude-sonnet-4-5", undefined, { thinkingBudget: 4096 });
    await provider.generate(request()).catch(() => {});
    expect(bodies[0]!.thinking).toEqual({ type: "enabled", budget_tokens: 4096 });
  });
});

describe("room for the answer of a model that thinks by default", () => {
  it.each([
    ["claude-opus-5-6", true],
    ["claude-sonnet-5-6", true],
    ["claude-opus-5", true],
    ["claude-haiku-5-5", true],
    ["claude-fable-5-2", true],
    ["claude-mythos-preview", true],
    ["us.anthropic.claude-sonnet-5-6-v1:0", true],
    ["claude-opus-4-8", false],
    ["claude-sonnet-4-6", false],
    ["claude-haiku-4-5-20251001", false],
    ["claude-opus-50", false],
    ["my-model", false],
  ])("%s thinks by default: %s", (model, thinks) =>
    expect(anthropicThinksByDefault(model)).toBe(thinks),
  );

  it.each([
    ["claude-sonnet-5-6", {}, {}, 32_000],
    ["claude-sonnet-5-6", { maxTokens: 2_000 }, {}, 2_000],
    ["claude-sonnet-5-6", {}, { maxOutputTokens: 500 }, 500],
    ["claude-sonnet-5-6", {}, { reasoningEffort: "" }, 32_000],
    ["claude-sonnet-5-6", { thinkingEffort: "low" }, {}, 32_000],
    ["claude-opus-4-8", {}, {}, 4_096],
  ])(
    "%s with %j and a request with %j gets %i output tokens",
    async (model, options, extra, tokens) => {
      const { bodies, provider } = claude(model, [text("ok")], options);
      await provider.generate(request(extra));
      await last(provider.stream!(request(extra)) as never);
      expect(bodies.map((body) => body.max_tokens)).toEqual([tokens, tokens]);
      expect(bodies[0]!.thinking === undefined).toBe(!("thinkingEffort" in options));
    },
  );
});
