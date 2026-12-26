// A model service that refuses `prompt_cache_key` without a word about it: seen at NVIDIA, where some models answer 422
// "input rejected by content safety screening" to a field they do not know.
import { describe, expect, it } from "vitest";
import { ChatCompletionsCompatibleProvider } from "./models.js";
import { promptCacheKeyFallbackFetch } from "./structured-output-native-fallback.js";
import type { ModelRequest } from "./types.js";

const SAFETY = "input rejected by content safety screening";
const request = {
  agent: { id: "a", name: "A", instructions: "Answer.", model: "m" },
  messages: [{ role: "user", content: "hi" }],
  tools: [],
  modalities: ["text"],
  promptCache: { key: "omega-sess-1" },
} as unknown as ModelRequest;

/** One provider and whether each request it sent had the key; `answer` is what the service says to one. */
function service(
  answer: (hasKey: boolean) => { readonly status: number; readonly message: string } | undefined,
  baseUrl = "https://models.example.com/v1",
) {
  const keys: boolean[] = [];
  const provider = new ChatCompletionsCompatibleProvider({
    id: "p",
    model: "m",
    baseUrl,
    apiKey: "a-made-up-key",
    fetch: (async (_url: unknown, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { stream?: boolean };
      keys.push(Object.hasOwn(body, "prompt_cache_key"));
      const refused = answer(keys.at(-1)!);
      if (refused !== undefined)
        return Response.json({ error: { message: refused.message } }, { status: refused.status });
      if (body.stream !== true)
        return Response.json({
          choices: [{ message: { content: "Hello." }, finish_reason: "stop" }],
        });
      const event = {
        choices: [{ index: 0, delta: { content: "Hello." }, finish_reason: "stop" }],
      };
      return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    }) as typeof fetch,
  });
  const ask = async (streamed = false): Promise<string> => {
    if (!streamed) return (await provider.generate(request)).content;
    let text = "";
    for await (const event of provider.stream(request))
      if (event.kind === "model.stream.delta") text += event.content;
    return text;
  };
  return { ask, keys };
}

describe("a refusal that does not name prompt_cache_key", () => {
  it("does not come from NVIDIA, which is not sent the key", async () => {
    const { ask, keys } = service(
      (hasKey) => (hasKey ? { status: 422, message: SAFETY } : undefined),
      "https://integrate.api.nvidia.com/v1",
    );
    expect([await ask(), await ask(true)]).toEqual(["Hello.", "Hello."]);
    expect(keys).toEqual([false, false]);
  });

  it.each([
    [422, SAFETY],
    [400, "Bad request"],
    [422, ""],
  ])(
    "is tried once more without the key, and later messages go without it (%i %j)",
    async (status, message) => {
      const { ask, keys } = service((hasKey) => (hasKey ? { status, message } : undefined));
      expect([await ask(), await ask(true), await ask()]).toEqual(["Hello.", "Hello.", "Hello."]);
      expect(keys).toEqual([true, false, false, false]);
    },
  );

  it("is tried once in all: when the key was not the reason, the next message is sent once", async () => {
    const { ask, keys } = service(() => ({ status: 422, message: SAFETY }));
    for (const _ of [1, 2, 3]) await expect(ask()).rejects.toThrow(SAFETY);
    expect(keys).toEqual([true, false, true, true]);
  });

  it.each([
    "messages.0.content: field required",
    "This model's maximum context length is 8192 tokens",
    "max_tokens is too large",
    "Output blocked by guardrail",
    "The response was blocked by our moderation system",
    "Output flagged by moderation",
    "The generated text violates our usage policy",
    "Response blocked for safety reasons",
    "You exceeded your current quota",
    "Your credit balance is too low",
    "The model m does not exist",
  ])("is not tried again when it says what it is about: %s", async (message) => {
    const { ask, keys } = service(() => ({ status: 400, message }));
    await expect(ask()).rejects.toThrow();
    expect(keys).toEqual([true]);
  });

  it("is tried again with a field of the request that has a sign in its name", async () => {
    const keys: boolean[] = [];
    const send = promptCacheKeyFallbackFetch(
      (async (_url: unknown, init: RequestInit) => {
        const hasKey = String(init.body).includes("prompt_cache_key");
        keys.push(hasKey);
        return new Response(hasKey ? SAFETY : "{}", { status: hasKey ? 422 : 200 });
      }) as typeof fetch,
      undefined,
      { tried: false },
    );
    const body = JSON.stringify({ "a(b": 1, "metadata[user": 1, prompt_cache_key: "k" });
    const answer = await send("https://models.example.com/v1", { method: "POST", body });
    expect([answer.status, keys]).toEqual([200, [true, false]]);
  });

  it("is not tried again at OpenAI, or after another status", async () => {
    const openAi = service(
      () => ({ status: 400, message: "Bad request" }),
      "https://api.openai.com/v1",
    );
    await expect(openAi.ask()).rejects.toThrow();
    expect(openAi.keys).toEqual([true]);
    const denied = service(() => ({ status: 403, message: SAFETY }));
    await expect(denied.ask()).rejects.toThrow();
    expect(denied.keys).toEqual([true]);
  });
});
