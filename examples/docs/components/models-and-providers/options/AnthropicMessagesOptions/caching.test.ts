// promptCaching adds cache_control to the last system block and the last tool, on every request.
// Anthropic reports cached prompt tokens in cache_read_input_tokens and cache_creation_input_tokens,
// outside input_tokens. Omega counts them in result.usage.inputTokens and breaks them out as
// cacheReadInputTokens and cacheWriteInputTokens; the completed event's raw usage keeps both fields.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./caching.ts";

const call = { id: "toolu_01", name: "look_up_order", arguments: { orderId: "A-1001" } };

/** The recorded reply, with Anthropic's cache counters added to its usage (JSON body and stream). */
function withCacheUsage(
  exchange: ReplayExchange,
  input: number,
  read: number,
  write: number,
): ReplayExchange {
  const cache = {
    input_tokens: input,
    cache_read_input_tokens: read,
    cache_creation_input_tokens: write,
  };
  const json = exchange.response.json as { usage: Record<string, number> };
  const sse = exchange.response.sse!.map((event) => {
    if (event.event !== "message_start") return event;
    const data = event.data as { message: { usage: Record<string, number> } };
    return {
      ...event,
      data: { ...data, message: { ...data.message, usage: { ...data.message.usage, ...cache } } },
    };
  });
  return {
    ...exchange,
    response: { ...exchange.response, json: { ...json, usage: { ...json.usage, ...cache } }, sse },
  };
}

test("cache breakpoints on the system prompt and the tool list", async () => {
  const { result, requests } = await withReplay(
    {
      exchanges: [
        replyExchange(MODELS.anthropic, { id: "01", toolCalls: [call] }),
        replyExchange(MODELS.anthropic, { id: "02", text: "Order A-1001 has shipped." }),
      ],
    },
    main,
  );
  assert.equal(result.result.content, "Order A-1001 has shipped.");
  assert.equal(requests.length, 2);
  for (const request of requests) {
    const system = request.body.system as { cache_control?: unknown }[];
    const tools = request.body.tools as { cache_control?: unknown }[];
    assert.deepEqual(system.at(-1)!.cache_control, { type: "ephemeral", ttl: "5m" });
    // The marker sits on the last caller tool; the server tools appended after it carry none.
    assert.deepEqual(tools[0]!.cache_control, { type: "ephemeral", ttl: "5m" });
    assert.deepEqual(
      tools.slice(1).map((entry) => entry.cache_control),
      [undefined, undefined],
    );
  }
});

test("usage.inputTokens counts the cached input too, with a cache breakdown; raw usage carries the cache counters", async () => {
  const { result } = await withReplay(
    {
      exchanges: [
        withCacheUsage(
          replyExchange(MODELS.anthropic, {
            id: "01",
            toolCalls: [call],
            usage: { input: 12, output: 20 },
          }),
          12,
          0,
          900,
        ),
        withCacheUsage(
          replyExchange(MODELS.anthropic, {
            id: "02",
            text: "Order A-1001 has shipped.",
            usage: { input: 30, output: 8 },
          }),
          30,
          900,
          0,
        ),
      ],
    },
    main,
  );
  assert.equal(result.result.content, "Order A-1001 has shipped.");
  const usage = result.result.usage!;
  // 12 + 30 uncached, plus the 900 tokens written to the cache on call 1 and read from it on call 2.
  assert.equal(usage.inputTokens, 1842);
  assert.equal(usage.outputTokens, 28);
  assert.equal(usage.cacheWriteInputTokens, 900);
  assert.equal(usage.cacheReadInputTokens, 900);
  assert.equal("cache_read_input_tokens" in usage, false);
  assert.deepEqual(result.cache, [
    { cache_read_input_tokens: 0, cache_creation_input_tokens: 900 },
    { cache_read_input_tokens: 900, cache_creation_input_tokens: 0 },
  ]);
});
