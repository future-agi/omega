import { describe, expect, it, vi } from "vitest";
import { ThinkingBinding, refusedThinkingFallbackFetch } from "./anthropic-thinking-binding.js";
import { AnthropicMessagesProvider, ChatCompletionsCompatibleProvider } from "./models.js";
import { BedrockConverseProvider } from "./bedrock-provider.js";
import { createRetryingModelProvider } from "./model-retry.js";
import {
  resolveRuntimeModelRetryOptions,
  retryTransientModelCall,
} from "./model-transient-retry.js";
import type { JsonObject, Message, ModelRequest } from "./types.js";

const BETA = "thinking-binding-controls-2026-08-01";
const REFUSED =
  'messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation. Remove the block, or set `thinking.block_binding.prefix_mismatch_behavior` to "drop_block".';

type Sent = {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: JsonObject;
};
type Answer = (sent: Sent, index: number) => string | undefined;

function step(n: number): Message[] {
  return [
    {
      role: "assistant",
      content: "",
      toolCalls: [
        {
          id: `t${n}`,
          name: "read",
          arguments: {},
          providerMetadata: {
            anthropic: { thinking: [{ type: "thinking", thinking: "", signature: `sig-${n}` }] },
          },
        },
      ],
    },
    { role: "tool", content: "text", toolCallId: `t${n}`, name: "read" },
  ];
}
const request = (messages: Message[], extra: Partial<ModelRequest> = {}): ModelRequest =>
  ({
    agent: { name: "a", instructions: "", model: "m" },
    messages: [{ role: "user", content: "go" }, ...messages],
    tools: [
      { name: "read", description: "Reads", inputSchema: { type: "object", properties: {} } },
    ],
    modalities: ["text"],
    ...extra,
  }) as unknown as ModelRequest;

/** A fetch that answers each call, with a 400 when `refusal` names one. */
function stub(refusal: Answer = () => undefined): {
  readonly fetch: typeof fetch;
  readonly sent: Sent[];
} {
  const sent: Sent[] = [];
  return {
    sent,
    fetch: (async (url: unknown, init: RequestInit) => {
      const call = {
        url: String(url),
        headers: { ...(init.headers as Record<string, string>) },
        body: JSON.parse(String(init.body)) as JsonObject,
      };
      sent.push(call);
      const message = refusal(call, sent.length - 1);
      if (message !== undefined)
        return Response.json(
          { type: "error", error: { type: "invalid_request_error", message } },
          { status: 400 },
        );
      if (call.url.endsWith("/count_tokens")) return Response.json({ input_tokens: 7 });
      return Response.json({
        id: "m",
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    }) as typeof fetch,
  };
}
const claude = (
  fetchImpl: typeof fetch,
  options: Partial<ConstructorParameters<typeof AnthropicMessagesProvider>[0]> = {},
): AnthropicMessagesProvider =>
  new AnthropicMessagesProvider({
    id: "anthropic:c",
    model: "claude-opus-5-6",
    token: async () => "k",
    authMode: "api-key",
    thinkingEffort: "medium",
    fetch: fetchImpl,
    ...options,
  });
const signatures = (sent: Sent): string[] =>
  (sent.body.messages as { content: unknown }[])
    .flatMap((message) => (Array.isArray(message.content) ? message.content : []) as JsonObject[])
    .filter((block) => block.type === "thinking")
    .map((block) => String(block.signature));
const betas = (sent: Sent): string[] =>
  (sent.headers["anthropic-beta"] ?? "").split(",").filter((name) => name !== "");
/** Refuses a request that still carries one of these signatures. */
const refuses =
  (...names: string[]): Answer =>
  (sent) =>
    signatures(sent).some((name) => names.includes(name)) ? REFUSED : undefined;
const noWait = { sleep: async () => {} };
const gateway = { baseUrl: "https://gateway.example" };

describe("thinking blocks of a changed conversation", () => {
  it("asks Anthropic's API to leave them out, next to the beta names already sent", async () => {
    const { fetch, sent } = stub();
    await claude(fetch, { betas: ["mine-2026-01-01"] }).generate(request(step(1)));
    expect(sent[0]!.body.thinking).toEqual({
      type: "adaptive",
      block_binding: { prefix_mismatch_behavior: "drop_block" },
    });
    expect(betas(sent[0]!)).toEqual(
      expect.arrayContaining(["mine-2026-01-01", "context-management-2025-06-27", BETA]),
    );
    expect(signatures(sent[0]!)).toEqual(["sig-1"]);
  });

  it.each([
    ["a model without the check", { model: "claude-opus-5" }],
    ["another address", gateway],
    ["no thinking asked for", { thinkingEffort: undefined }],
    [
      "a thinking budget",
      { model: "claude-sonnet-4-5", thinkingEffort: undefined, thinkingBudget: 2048 },
    ],
  ])("sends neither the setting nor its header for %s", async (_name, options) => {
    const { fetch, sent } = stub();
    await claude(fetch, options as object).generate(request(step(1)));
    expect(JSON.stringify(sent[0]!.body)).not.toContain("block_binding");
    expect(betas(sent[0]!)).not.toContain(BETA);
  });

  it.each([
    "claude-opus-5-5",
    "claude-sonnet-5-5",
    "claude-sonnet-5-6",
    "claude-haiku-5-5",
    "claude-fable-5-1",
    "claude-fable-5-2",
    "claude-mythos-5-2",
  ])("asks for %s", async (model) => {
    const { fetch, sent } = stub();
    await claude(fetch, { model }).generate(request(step(1)));
    expect(betas(sent[0]!)).toContain(BETA);
  });

  it("sends a refused call once more without them on another route, and leaves them out from then on", async () => {
    const { fetch, sent } = stub(refuses("sig-1", "sig-2"));
    const provider = createRetryingModelProvider(claude(fetch, gateway), {
      maxRetries: 1,
      ...noWait,
    });
    await expect(provider.generate(request([...step(1), ...step(2)]))).resolves.toMatchObject({
      content: "ok",
    });
    await provider.generate(request([...step(1), ...step(2), ...step(3)]));
    expect(sent.map(signatures)).toEqual([["sig-1", "sig-2"], [], ["sig-3"]]);
    expect(sent.flatMap(betas)).not.toContain(BETA);
    expect((sent[1]!.body.messages as JsonObject[]).map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
      "user",
    ]);
  });

  it("counts it as a retry: with none allowed the call fails, and the next one works", async () => {
    const { fetch, sent } = stub(refuses("sig-1"));
    const provider = createRetryingModelProvider(claude(fetch, gateway), {
      maxRetries: 0,
      ...noWait,
    });
    await expect(provider.generate(request(step(1)))).rejects.toThrow(
      "bound to a different conversation",
    );
    expect(sent).toHaveLength(1);
    await expect(provider.generate(request(step(1)))).resolves.toMatchObject({ content: "ok" });
  });

  it("shares one count with the other retries of the call", async () => {
    let calls = 0;
    const provider = claude(
      (async (_url: unknown, init: RequestInit) => {
        calls += 1;
        return String(init.body).includes("sig-1")
          ? Response.json({ error: { message: REFUSED } }, { status: 400 })
          : Response.json({}, { status: 503 });
      }) as typeof fetch,
      gateway,
    );
    await expect(
      createRetryingModelProvider(provider, {
        maxRetries: 1,
        isAdditionalReplaySafe: () => true,
        ...noWait,
      }).generate(request(step(1))),
    ).rejects.toThrow("503");
    expect(calls).toBe(2);
  });

  it.each([
    [1, 2],
    [0, 1],
  ])("counts a stream the same way (%i allowed)", async (maxRetries, requests) => {
    const { fetch, sent } = stub(refuses("sig-1"));
    const events = createRetryingModelProvider(claude(fetch, gateway), { maxRetries, ...noWait })
      .stream!(request(step(1)));
    await (async () => {
      for await (const _event of events);
    })().catch(() => undefined);
    expect(sent).toHaveLength(requests);
  });

  it.each([
    [true, 2],
    [false, 1],
  ])("follows the runtime's own switch (modelRetry %s)", async (enabled, requests) => {
    const { fetch, sent } = stub(refuses("sig-1"));
    const provider = claude(fetch, gateway);
    await retryTransientModelCall(() => provider.generate(request(step(1))), {
      policy: resolveRuntimeModelRetryOptions(enabled, {}),
    }).catch(() => undefined);
    expect(sent).toHaveLength(requests);
  });

  it("mends two calls that are refused at the same time", async () => {
    const { fetch, sent } = stub(refuses("sig-1"));
    const provider = createRetryingModelProvider(claude(fetch, gateway), {
      maxRetries: 1,
      ...noWait,
    });
    const answers = await Promise.all([
      provider.generate(request(step(1))),
      provider.generate(request(step(1))),
    ]);
    expect(answers.map((answer) => answer.content)).toEqual(["ok", "ok"]);
    expect(sent).toHaveLength(4);
  });

  it("ends after one more request when a conversation has more old blocks than it remembers", async () => {
    const steps = Array.from({ length: 2_001 }, (_, index) => step(index)).flat();
    const { fetch, sent } = stub((call) => (signatures(call).length > 0 ? REFUSED : undefined));
    const provider = claude(fetch, gateway);
    await provider.generate(request(steps));
    await provider.countTokens(request(steps));
    expect(sent.map((call) => signatures(call).length)).toEqual([2_001, 0, 0]);
  });

  it("does not repeat a refusal that has no thinking block left to drop", async () => {
    const { fetch, sent } = stub(() => REFUSED);
    await expect(
      createRetryingModelProvider(claude(fetch, gateway), noWait).generate(request(step(1))),
    ).rejects.toThrow("400");
    expect(sent).toHaveLength(2);
  });

  it("stops sending the setting when the API refuses it, and keeps its other defaults", async () => {
    const { fetch, sent } = stub((call) =>
      betas(call).includes(BETA)
        ? `Unexpected value(s) \`${BETA}\` for the \`anthropic-beta\` header.`
        : undefined,
    );
    const provider = createRetryingModelProvider(claude(fetch), noWait);
    await provider.generate(request(step(1)));
    await provider.generate(request(step(1)));
    expect(sent.map((call) => betas(call).includes(BETA))).toEqual([true, false, false]);
    expect(sent[2]!.body.thinking).toEqual({ type: "adaptive" });
    expect(betas(sent[2]!)).toContain("context-management-2025-06-27");
  });

  it("counts tokens of a changed conversation too", async () => {
    const { fetch, sent } = stub(refuses("sig-1"));
    await expect(claude(fetch, gateway).countTokens(request(step(1)))).resolves.toMatchObject({
      inputTokens: 7,
    });
    expect(sent.map(signatures)).toEqual([["sig-1"], []]);
    const own = stub();
    await claude(own.fetch).countTokens(request(step(1)));
    expect(betas(own.sent[0]!)).toContain(BETA);
  });

  it("does the same on Amazon Bedrock", async () => {
    const bodies: string[] = [];
    const provider = createRetryingModelProvider(
      new BedrockConverseProvider({
        model: "anthropic.claude-opus-5-6",
        region: "us-east-1",
        apiKey: "k",
        fetch: (async (_url: unknown, init: RequestInit) => {
          bodies.push(String(init.body));
          return bodies.length === 1
            ? Response.json({ message: REFUSED }, { status: 400 })
            : Response.json({
                output: { message: { role: "assistant", content: [{ text: "ok" }] } },
                stopReason: "end_turn",
                usage: { inputTokens: 1, outputTokens: 1 },
              });
        }) as typeof fetch,
      } as ConstructorParameters<typeof BedrockConverseProvider>[0]),
      noWait,
    );
    const messages: Message[] = [
      {
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "t1",
            name: "read",
            arguments: {},
            providerMetadata: {
              bedrock: { reasoning: [{ reasoningText: { text: "", signature: "sig-1" } }] },
            },
          },
        ],
      },
      { role: "tool", content: "text", toolCallId: "t1", name: "read" },
    ];
    await expect(provider.generate(request(messages))).resolves.toMatchObject({ content: "ok" });
    expect(bodies.map((body) => body.includes("sig-1"))).toEqual([true, false]);
  });
});

describe("thinking a Chat Completions route hands on", () => {
  const raw = {
    error: {
      message: "Provider returned error",
      code: 400,
      metadata: {
        raw: JSON.stringify({
          type: "error",
          error: { type: "invalid_request_error", message: REFUSED },
        }),
      },
    },
  };
  const details = (body: JsonObject): number =>
    (body.messages as JsonObject[]).filter((message) => message.reasoning_details !== undefined)
      .length;

  /** A route that thinks before each of its first two tool calls, then answers; `refusal` may answer a request with a 400. */
  function route(refusal: (body: JsonObject, index: number) => unknown): {
    readonly provider: ChatCompletionsCompatibleProvider;
    readonly bodies: JsonObject[];
  } {
    const bodies: JsonObject[] = [];
    let steps = 0;
    const provider = new ChatCompletionsCompatibleProvider({
      id: "openrouter:c",
      apiKey: "k",
      baseUrl: "https://openrouter.ai/api/v1",
      model: "anthropic/claude-opus-5.6",
      fetch: (async (_url: unknown, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as JsonObject;
        bodies.push(body);
        const refused = refusal(body, bodies.length - 1);
        if (refused !== undefined) return Response.json(refused, { status: 400 });
        steps += 1;
        const call = {
          id: `c${steps}`,
          type: "function",
          function: { name: "read", arguments: "{}" },
        };
        const thinking =
          steps === 1
            ? { type: "reasoning.text", text: "", signature: "sig-1" }
            : { type: "reasoning.encrypted", data: "data-2" };
        const message =
          steps < 3
            ? {
                role: "assistant",
                content: "",
                reasoning_details: [{ type: "reasoning.text", text: "a part" }, thinking],
                tool_calls: [call],
              }
            : { role: "assistant", content: "ok" };
        return Response.json({
          choices: [{ index: 0, finish_reason: steps < 3 ? "tool_calls" : "stop", message }],
        });
      }) as typeof fetch,
    });
    return { provider, bodies };
  }
  async function turn(provider: {
    generate: ChatCompletionsCompatibleProvider["generate"];
  }): Promise<unknown> {
    const messages: Message[] = [];
    for (;;) {
      const answer = await provider.generate(request([...messages]));
      const call = answer.toolCalls?.[0];
      if (call === undefined) return answer.content;
      messages.push(
        { role: "assistant", content: "", toolCalls: answer.toolCalls! },
        { role: "tool", content: "text", toolCallId: call.id, name: "read" },
      );
    }
  }

  it("is sent once more without it, and stays out", async () => {
    const { provider, bodies } = route((body, index) =>
      index === 2 && details(body) === 2 ? raw : undefined,
    );
    await expect(
      turn(createRetryingModelProvider(provider, { maxRetries: 1, ...noWait })),
    ).resolves.toBe("ok");
    expect(bodies.map(details)).toEqual([0, 1, 2, 0]);
    expect(
      (bodies[3]!.messages as JsonObject[]).filter((message) => message.tool_calls !== undefined),
    ).toHaveLength(2);
  });

  it("uses one of the caller's retries, so none is sent when there are none", async () => {
    const { provider, bodies } = route((body) => (details(body) > 0 ? raw : undefined));
    await expect(
      turn(createRetryingModelProvider(provider, { maxRetries: 0, ...noWait })),
    ).rejects.toThrow("400");
    expect(bodies).toHaveLength(2);
  });

  it("remembers a refused block by a short name, however long its signature is", () => {
    const binding = new ThinkingBinding(false);
    const messages = [
      {
        role: "assistant",
        content: "a",
        reasoning_details: [{ type: "reasoning.text", signature: "s".repeat(1_000_000) }],
      },
    ];
    expect(binding.learn(REFUSED, { messages })).toBe(true);
    expect([...binding["refused"]].map((key) => key.length)).toEqual([44]);
    expect(binding.withoutRefused(messages)).toEqual([{ role: "assistant", content: "a" }]);
  });

  it("does not read the request again while nothing was refused", async () => {
    const messages = [{ role: "assistant", content: "a", reasoning_details: [] }];
    const init = { method: "POST", body: JSON.stringify({ messages }) };
    const send = vi.fn(async () => Response.json({}));
    const parse = vi.spyOn(JSON, "parse");
    try {
      const wrapped = refusedThinkingFallbackFetch(
        send as unknown as typeof fetch,
        new ThinkingBinding(false),
      );
      await wrapped("https://route.test", init);
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
    expect(send.mock.calls).toEqual([["https://route.test", init]]);
  });

  it("leaves any other refusal and its thinking alone", async () => {
    const { provider, bodies } = route((body) =>
      details(body) > 0 ? { error: { message: "bad tool" } } : undefined,
    );
    await expect(
      turn(createRetryingModelProvider(provider, { maxRetries: 1, ...noWait })),
    ).rejects.toThrow("400");
    expect(bodies.map(details)).toEqual([0, 1]);
  });
});
