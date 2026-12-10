import { describe, expect, it } from "vitest";
import { ChatCompletionsCompatibleProvider } from "./models.js";
import { collectModelStream } from "./streaming.js";
import type { AgentSpec, JsonObject, JsonValue, ModelRequest, ToolCall } from "./types.js";

type HistoryOrigin = "restored" | "generate" | "stream";
type WireToolCall = {
  id: string;
  type: string;
  function: { name: string; arguments: string };
  extra_content?: JsonValue;
};
type WireBody = {
  messages: Array<{ role: string; tool_calls?: WireToolCall[] }>;
};

const agent: AgentSpec = {
  id: "signature-replay-agent",
  name: "Signature replay agent",
  instructions: "Report the weather.",
  model: "gemini-signature-fixture"
};
const unsignedCases: Array<{ label: string; metadata: JsonObject; expected: JsonObject }> = [
  {
    label: "empty metadata",
    metadata: {},
    expected: { google: { thought_signature: "skip_thought_signature_validator" } }
  },
  {
    label: "an empty google object",
    metadata: { google: {} },
    expected: { google: { thought_signature: "skip_thought_signature_validator" } }
  },
  {
    label: "unrelated top-level metadata",
    metadata: { vendor: { marker: "fixture-route" } },
    expected: {
      vendor: { marker: "fixture-route" },
      google: { thought_signature: "skip_thought_signature_validator" }
    }
  },
  {
    label: "unrelated google and top-level metadata",
    metadata: { google: { marker: "fixture-google" }, vendor: { marker: "fixture-route" } },
    expected: {
      google: { marker: "fixture-google", thought_signature: "skip_thought_signature_validator" },
      vendor: { marker: "fixture-route" }
    }
  },
  {
    label: "an empty signature",
    metadata: { google: { thought_signature: "", marker: "fixture-google" } },
    expected: { google: { thought_signature: "skip_thought_signature_validator", marker: "fixture-google" } }
  },
  {
    label: "a null signature",
    metadata: { google: { thought_signature: null, marker: "fixture-google" } },
    expected: { google: { thought_signature: "skip_thought_signature_validator", marker: "fixture-google" } }
  }
];
const signedMetadata: JsonObject = {
  google: { thought_signature: "fixture-captured-signature", marker: "fixture-google" },
  vendor: { marker: "fixture-route" }
};

function requestWith(calls: ToolCall[] = []): ModelRequest {
  return {
    agent,
    messages: [
      { role: "user", content: "What is the weather in Paris?" },
      ...(calls.length > 0 ? [
        { role: "assistant" as const, content: "", toolCalls: calls },
        ...calls.map((call) => ({
          role: "tool" as const,
          name: call.name,
          toolCallId: call.id,
          content: "Sunny, 24 degrees."
        }))
      ] : [])
    ],
    tools: [{
      name: "get_weather",
      description: "Get the weather for a city.",
      inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] }
    }],
    modalities: ["text"]
  };
}

function eventStream(chunks: JsonObject[]): Response {
  return new Response(
    chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } }
  );
}

async function replay(
  origin: HistoryOrigin,
  metadata: Array<JsonValue | undefined>,
  fallback: boolean | undefined
): Promise<WireToolCall[]> {
  const fixtures: ToolCall[] = metadata.map((value, index) => ({
    id: `weather-${index}`,
    name: "get_weather",
    arguments: { city: "Paris" },
    ...(value !== undefined ? { providerMetadata: structuredClone(value) } : {})
  }));
  const wireCalls = fixtures.map((call) => ({
    id: call.id,
    type: "function",
    function: { name: call.name, arguments: JSON.stringify(call.arguments) },
    ...(call.providerMetadata !== undefined ? { extra_content: call.providerMetadata } : {})
  }));
  const replayBodies: WireBody[] = [];
  let requestCount = 0;
  const provider = new ChatCompletionsCompatibleProvider({
    id: "gemini-signature-fixture",
    model: "google/gemini-3.5-flash",
    baseUrl: "https://signature-replay.example.test/v1",
    apiKey: "fixture-auth-marker",
    ...(fallback !== undefined ? { thoughtSignatureFallback: fallback } : {}),
    fetch: async (_url, init) => {
      requestCount += 1;
      if (origin !== "restored" && requestCount === 1) {
        if (origin === "stream") {
          return eventStream([
            { choices: [{ index: 0, delta: { tool_calls: wireCalls.map((call, index) => ({
              ...call,
              index,
              function: { name: call.function.name, arguments: '{"city":' }
            })) }, finish_reason: null }] },
            { choices: [{ index: 0, delta: { tool_calls: wireCalls.map((_call, index) => ({
              index,
              function: { arguments: '"Paris"}' }
            })) }, finish_reason: "tool_calls" }] }
          ]);
        }
        return Response.json({
          choices: [{ index: 0, message: { role: "assistant", content: "", tool_calls: wireCalls }, finish_reason: "tool_calls" }]
        });
      }
      replayBodies.push(JSON.parse(String(init?.body)) as WireBody);
      return origin === "stream"
        ? eventStream([{ choices: [{ index: 0, delta: { content: "Sunny." }, finish_reason: "stop" }] }])
        : Response.json({ choices: [{ index: 0, message: { role: "assistant", content: "Sunny." }, finish_reason: "stop" }] });
    }
  });

  let calls = fixtures;
  if (origin !== "restored") {
    const response = origin === "stream"
      ? await collectModelStream(provider.stream(requestWith()))
      : await provider.generate(requestWith());
    calls = [...(response.toolCalls ?? [])];
    // Both capture paths must retain the unsigned metadata before the replay fills the gap.
    expect(calls).toEqual(fixtures);
  }
  const beforeReplay = structuredClone(calls);
  if (origin === "stream") {
    await collectModelStream(provider.stream(requestWith(calls)));
  } else {
    await provider.generate(requestWith(calls));
  }
  expect(calls).toEqual(beforeReplay);
  expect(requestCount).toBe(origin === "restored" ? 1 : 2);
  expect(replayBodies).toHaveLength(1);
  const sentCalls = replayBodies[0]!.messages.find((message) => message.role === "assistant")?.tool_calls;
  expect(sentCalls).toHaveLength(fixtures.length);
  expect(sentCalls!.map((call) => ({ id: call.id, type: call.type, function: call.function }))).toEqual(
    fixtures.map((call) => ({
      id: call.id,
      type: "function",
      function: { name: "get_weather", arguments: '{"city":"Paris"}' }
    }))
  );
  return sentCalls!;
}

for (const origin of ["restored", "generate", "stream"] as const) {
  describe(`thoughtSignatureFallback with ${origin} tool calls`, () => {
    it.each(unsignedCases)("fills a missing signature with $label without dropping other metadata", async ({ metadata, expected }) => {
      const calls = await replay(origin, [metadata], true);
      expect(calls[0]!.extra_content).toEqual(expected);
    });

    it("still fills a call with no metadata", async () => {
      const calls = await replay(origin, [undefined], true);
      expect(calls[0]!.extra_content).toEqual({ google: { thought_signature: "skip_thought_signature_validator" } });
    });

    it("preserves a captured signature and all accompanying metadata verbatim", async () => {
      const calls = await replay(origin, [signedMetadata], true);
      expect(calls[0]!.extra_content).toEqual(signedMetadata);
    });

    it("filters replay-only namespaces before merging the fallback into retained metadata", async () => {
      const calls = await replay(origin, [{
        google: {},
        vendor: { marker: "fixture-route" },
        anthropic: { marker: "fixture-private-replay" },
        bedrock: { marker: "fixture-private-replay" },
        openaiResponses: { marker: "fixture-private-replay" },
        chatCompletions: { reasoningContent: "fixture-reasoning" }
      }], true);
      expect(calls[0]!.extra_content).toEqual({
        google: { thought_signature: "skip_thought_signature_validator" },
        vendor: { marker: "fixture-route" }
      });
    });

    for (const fallback of [undefined, false]) {
      it(`adds no signature when the option is ${fallback === undefined ? "absent" : "false"}`, async () => {
        const metadata = [undefined, ...unsignedCases.map((fixture) => fixture.metadata), signedMetadata];
        const calls = await replay(origin, metadata, fallback);
        expect(calls[0]).not.toHaveProperty("extra_content");
        expect(calls.slice(1).map((call) => call.extra_content)).toEqual(metadata.slice(1));
      });
    }
  });
}
