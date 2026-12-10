import { describe, expect, it, vi } from "vitest";
import * as models from "./models.js";
import { collectModelStream } from "./streaming.js";
import type { JsonObject, ModelRequest, ModelResponse } from "./types.js";

const request: ModelRequest = {
  agent: { id: "logprobs-test", name: "Logprobs test", instructions: "Reply briefly.", model: "test" },
  messages: [{ role: "user", content: "Hello" }], tools: [], modalities: ["text"]
};
const entries = [
  { token: "Hello", logprob: -0.1, bytes: [72], top_logprobs: [{ token: "Hello", logprob: -0.1 }, { token: "Hi", logprob: -2 }] },
  { token: "!", logprob: 0 }
];
const normalized = [
  { token: "Hello", logprob: -0.1, topLogprobs: [{ token: "Hello", logprob: -0.1 }, { token: "Hi", logprob: -2 }] },
  { token: "!", logprob: 0 }
];
function setup(content?: unknown, baseUrl = "https://compatible.example/v1", additionalChoices = false) {
  const bodies: JsonObject[] = [];
  const token = vi.fn(() => "fixture");
  const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as JsonObject;
    bodies.push(body);
    const logprobs = content === undefined ? {} : { logprobs: { content } };
    // A numeric JSON exponent tests non-finite values without JSON.stringify turning Infinity into null.
    const json = (value: unknown) => JSON.stringify(value).replaceAll('"overflow"', "1e999");
    if (!body.stream) return new Response(json({ choices: [{ message: { content: "Hello!" }, finish_reason: "stop", ...logprobs }] }));
    const chunks = Array.isArray(content) && content.length > 0 ? content.map((entry) => ({ choices: [{ index: 0, delta: {}, logprobs: { content: [entry] } }] }))
      : [{ choices: [{ index: 0, delta: {}, ...logprobs }] }];
    const other = additionalChoices ? [{ choices: [{ index: 1, delta: {}, logprobs: { content: [{ token: "Wrong choice", logprob: -1 }] } }] }] : [];
    return new Response([...chunks, ...other, { choices: [{ index: 0, delta: { content: "Hello!" }, finish_reason: "stop" }] }, { choices: [], usage: { completion_tokens: 2 } }]
      .map((chunk) => `data: ${json(chunk)}\n\n`).join("") + "data: [DONE]\n\n");
  });
  const provider = new models.ChatCompletionsCompatibleProvider({ id: "test", model: "test", baseUrl, fetch, token });
  return { provider, bodies, token, fetch };
}
function input(options: object): ModelRequest { return { ...request, ...options } as ModelRequest; }
async function stream(provider: ReturnType<typeof setup>["provider"], value = request) {
  for await (const event of provider.stream(value)) if (event.kind === "model.stream.completed") return event.response!;
  throw new Error("Missing completion");
}
function logprobs(response: ModelResponse): unknown { return (response as ModelResponse & { logprobs?: unknown }).logprobs; }

describe("Chat Completions logprobs", () => {
  it("serializes true false and boundary topLogprobs on all compatible endpoints", async () => {
    for (const url of ["https://compatible.example/v1", "https://openrouter.ai/api/v1"]) {
      for (const options of [{ logprobs: false }, { logprobs: true }, { logprobs: true, topLogprobs: 0 }, { logprobs: true, topLogprobs: 20 }]) {
        const s = setup(undefined, url);
        await s.provider.generate(input(options));
        await stream(s.provider, input(options));
        for (const body of s.bodies) {
          expect(body.logprobs).toBe(options.logprobs);
          if ("topLogprobs" in options) expect(body.top_logprobs).toBe(options.topLogprobs);
          else expect(body).not.toHaveProperty("top_logprobs");
          expect(body).not.toHaveProperty("topLogprobs");
        }
      }
    }
  });
  it("rejects malformed logprobs and dependent topLogprobs before auth and fetch", async () => {
    for (const options of [
      ...[null, "true", 1, {}].map((logprobs) => ({ logprobs })),
      ...[-1, 21, 0.5, NaN, Infinity, "2", null].map((topLogprobs) => ({ logprobs: true, topLogprobs })),
      { topLogprobs: 0 }, { logprobs: false, topLogprobs: 1 }
    ]) {
      const s = setup();
      await expect(s.provider.generate(input(options))).rejects.toThrow(/ModelRequest\.(logprobs|topLogprobs)/);
      await expect(stream(s.provider, input(options))).rejects.toThrow(/ModelRequest\.(logprobs|topLogprobs)/);
      expect(s.token).not.toHaveBeenCalled();
      expect(s.fetch).not.toHaveBeenCalled();
    }
  });
  it("normalizes JSON and ordered SSE logprobs identically", async () => {
    const s = setup(entries, "https://compatible.example/v1", true);
    const generated = await s.provider.generate(input({ logprobs: true, topLogprobs: 2 }));
    const streamed = await stream(s.provider, input({ logprobs: true, topLogprobs: 2 }));
    expect(logprobs(generated)).toEqual(normalized);
    expect(logprobs(streamed)).toEqual(normalized);
  });
  it("preserves normalized logprobs through runtime stream collection", async () => {
    const s = setup(entries);
    expect(logprobs(await collectModelStream(s.provider.stream(input({ logprobs: true }))))).toEqual(normalized);
  });
  it("reads streamed logprobs from choice index 0 wherever it appears in the chunk", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response([
      { choices: [{ index: 1, delta: {} }, { index: 0, delta: {}, logprobs: { content: [entries[1]] } }] },
      { choices: [{ index: 0, delta: { content: "!" }, finish_reason: "stop" }] }
    ].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n"));
    const provider = new models.ChatCompletionsCompatibleProvider({ id: "test", model: "test", baseUrl: "https://compatible.example/v1", fetch, token: () => "fixture" });
    expect(logprobs(await stream(provider, input({ logprobs: true })))).toEqual([normalized[1]]);
  });

  it("drops malformed tokens and alternatives including non-finite values", async () => {
    const s = setup([
      null, {}, { token: 42, logprob: -1 }, { token: "bad", logprob: "-1" }, { token: "bad", logprob: "overflow" },
      { token: "valid", logprob: -0.5, top_logprobs: [null, { token: 1, logprob: -2 }, { token: "bad", logprob: "overflow" }, { token: "ok", logprob: -2 }] },
      { token: "", logprob: 0, top_logprobs: "invalid" }
    ]);
    const expected = [{ token: "valid", logprob: -0.5, topLogprobs: [{ token: "ok", logprob: -2 }] }, { token: "", logprob: 0 }];
    expect(logprobs(await s.provider.generate(request))).toEqual(expected);
    expect(logprobs(await stream(s.provider))).toEqual(expected);
  });
  it("preserves present empty logprobs arrays in JSON and SSE", async () => {
    for (const content of [[], [null]]) {
      const s = setup(content);
      expect(logprobs(await s.provider.generate(request))).toEqual([]);
      expect(logprobs(await stream(s.provider))).toEqual([]);
    }
    const emptyAlternatives = setup([{ token: "ok", logprob: -1, top_logprobs: [] }]);
    expect(logprobs(await emptyAlternatives.provider.generate(request))).toEqual([{ token: "ok", logprob: -1, topLogprobs: [] }]);
    expect(logprobs(await stream(emptyAlternatives.provider))).toEqual([{ token: "ok", logprob: -1, topLogprobs: [] }]);
  });
  it("CONTROL: omitted and inherited request options leave bodies unchanged", async () => {
    const s = setup();
    await s.provider.generate(request);
    const inherited = Object.assign(Object.create({ logprobs: "invalid", topLogprobs: -1 }), request) as ModelRequest;
    await s.provider.generate(inherited);
    await stream(s.provider, inherited);
    expect(s.bodies[0]).toEqual(s.bodies[1]);
    for (const body of s.bodies) {
      expect(body).not.toHaveProperty("logprobs");
      expect(body).not.toHaveProperty("top_logprobs");
    }
  });
  it("CONTROL: missing null and malformed response logprobs stay absent", async () => {
    for (const content of [undefined, null, {}, "invalid"]) {
      const s = setup(content);
      expect(await s.provider.generate(request)).not.toHaveProperty("logprobs");
      expect(await stream(s.provider)).not.toHaveProperty("logprobs");
    }
  });
});
