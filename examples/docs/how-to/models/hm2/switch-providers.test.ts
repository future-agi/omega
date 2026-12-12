// Switch providers: one unchanged agent runs on three vendors, chosen by AGENT_MODEL. Each run goes
// to that vendor's endpoint with that vendor's key and is priced from the table; an unlisted model
// is refused before any request.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ModelProviderHttpError } from "@omega/core";
import { MODEL_KEY_ENV, MODELS } from "../../../_shared/models.ts";
import { installReplayFetch, markTestFetch, replyExchange, vendorEndpoint, withReplay } from "@omega/core/testing";
import { ANSWER, SWITCHED, main as check, runOn, runUnpriced } from "./switch-providers-check.ts";
import { main } from "./switch-providers.ts";

test("the same agent runs on each vendor: its endpoint, its key variable, the same prompt and tools", async (t) => {
  t.mock.method(console, "log", () => {});
  const systems = new Set<string>();
  for (const vendor of SWITCHED) {
    const { result, requests } = await runOn(vendor);
    assert.equal(result.content, ANSWER);
    assert.equal(result.usage?.costUsd, 0.0009, "two calls of 50 input and 10 output tokens at $5 and $20");
    assert.deepEqual(requests.map((request) => request.url), [vendorEndpoint(MODELS[vendor]).url, vendorEndpoint(MODELS[vendor]).url]);
    assert.deepEqual(requests[0]!.view.tools, ["get_weather"]);
    systems.add(requests[0]!.view.system);
  }
  assert.equal(systems.size, 1, "every vendor was shown the same instructions");
});

test("with every vendor's key set at once, each request carries only its own vendor's key", async (t) => {
  t.mock.method(console, "log", () => {});
  const keys = { openai: "sk-openai-placeholder", anthropic: "sk-ant-placeholder", google: "gemini-placeholder" };
  const saved = SWITCHED.map((vendor) => [MODEL_KEY_ENV[vendor], process.env[MODEL_KEY_ENV[vendor]]] as const);
  for (const vendor of SWITCHED) process.env[MODEL_KEY_ENV[vendor]] = keys[vendor as keyof typeof keys];
  try {
    for (const vendor of SWITCHED) {
      const model = MODELS[vendor];
      const sent: { headers: Record<string, string>; body: string }[] = [];
      const fixture = {
        exchanges: [
          replyExchange(model, { id: "01", toolCalls: [{ id: "call_1", name: "get_weather", arguments: { city: "Lisbon" } }] }),
          replyExchange(model, { id: "02", text: ANSWER })
        ]
      };
      await withReplay(fixture, () => {
        // Record the unredacted request, then hand it to the replay. The provider is built inside
        // main(), so it picks up this fetch.
        const replay = globalThis.fetch;
        globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
          const headers: Record<string, string> = {};
          new Headers(init?.headers).forEach((value, name) => (headers[name] = value));
          sent.push({ headers, body: String(init?.body ?? "") });
          return replay(input, init);
        }) as typeof fetch);
        return main(model);
      });
      const own = keys[vendor as keyof typeof keys];
      const others = Object.values(keys).filter((key) => key !== own);
      assert.equal(sent.length, 2);
      for (const request of sent) {
        if (vendor === "anthropic") assert.equal(request.headers["x-api-key"], own);
        else assert.equal(request.headers.authorization, `Bearer ${own}`);
        const everything = JSON.stringify(request.headers) + request.body;
        for (const other of others) assert.equal(everything.includes(other), false, `${vendor} was sent another vendor's key`);
      }
    }
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("without the vendor's key variable, the request goes out with no key and the vendor refuses it", async () => {
  delete process.env.OPENAI_API_KEY;
  const replay = installReplayFetch({
    exchanges: [{
      request: { url: vendorEndpoint(MODELS.openai).url },
      response: { status: 401, json: { error: { message: "Missing bearer authentication in header" } } }
    }]
  });
  try {
    await assert.rejects(main(MODELS.openai), (error: unknown) =>
      error instanceof ModelProviderHttpError &&
      error.status === 401 &&
      error.message === "No API key for openai. Set OPENAI_API_KEY and run again. See https://docs.futureagi.com/docs/omega/help/troubleshooting/models-and-keys#no-api-key.");
    replay.assertDone();
    assert.equal(replay.requests[0]!.headers.authorization, undefined);
  } finally {
    replay.restore();
  }
});

test("a model missing from the price table is refused before any request", async () => {
  const refusal = await runUnpriced();
  assert.ok(refusal !== undefined);
  assert.equal(refusal.dimension, "usd");
  assert.match(refusal.message, /no price for mistral:mistral-large-latest/);
});

test("the check script prints each vendor's run and the refusal", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await check();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    `openai:gpt-4o-mini: ${ANSWER}`,
    "  cost: $0.000900",
    "  2 requests to https://api.openai.com/v1/responses",
    "  key from OPENAI_API_KEY, sent in the authorization header",
    `anthropic:claude-sonnet-4-6: ${ANSWER}`,
    "  cost: $0.000900",
    "  2 requests to https://api.anthropic.com/v1/messages",
    "  key from ANTHROPIC_API_KEY, sent in the x-api-key header",
    `google:gemini-3.5-flash: ${ANSWER}`,
    "  cost: $0.000900",
    "  2 requests to https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    "  key from GEMINI_API_KEY, sent in the authorization header",
    "mistral:mistral-large-latest: refused before any request (no price for mistral:mistral-large-latest)"
  ]);
});
