import { describe, expect, it } from "vitest";
import { AnthropicMessagesProvider } from "./models.js";
import type { Message, ModelRequest } from "./types.js";

const KEY = "omegaStableCacheBreakpoint";
type Body = { messages: { role: string; content: string | { type: string; cache_control?: unknown }[] }[]; system?: { cache_control?: unknown }[]; tools?: { cache_control?: unknown }[] };

async function send(messages: Message[], agentExtra: Record<string, unknown> = {}): Promise<Body> {
  let body: Body | undefined;
  const provider = new AnthropicMessagesProvider({
    id: "anthropic:claude-sonnet-4-5", model: "claude-sonnet-4-5", authMode: "apiKey", token: () => "sk-ant-api03-x",
    fetch: (async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body)) as Body;
      return new Response(JSON.stringify({ id: "m", type: "message", role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch
  });
  const request: ModelRequest = { agent: { id: "a", name: "A", model: "claude-sonnet-4-5", instructions: "Be brief.", ...agentExtra }, messages, tools: [], modalities: ["text"] } as ModelRequest;
  await provider.generate(request);
  return body!;
}
const marks = (body: Body): number[] => body.messages.map((message, index) => (JSON.stringify(message).includes("cache_control") ? index : -1)).filter((index) => index >= 0);

const convo = (stable?: number): Message[] => [
  { role: "system", content: "Be brief." },
  { role: "user", content: "one" },
  { role: "assistant", content: "two" },
  { role: "user", content: "three" },
  { role: "assistant", content: "four" },
  { role: "user", content: "five" }
].map((message, index) => (index === stable ? { ...message, metadata: { [KEY]: true } } : message)) as Message[];

describe("a message marked as a stable cache breakpoint", () => {
  it("gets a cache_control on its last block, next to the last-message mark", async () => {
    const body = await send(convo(3));
    expect(marks(body)).toEqual([2, 4]);
  });

  it("is not marked when no message asks, so the request is as before", async () => {
    expect(marks(await send(convo()))).toEqual([4]);
  });

  it("is ignored while prompt caching is off", async () => {
    expect(marks(await send(convo(3), { promptCaching: false }))).toEqual([]);
  });

  it("never brings a request over four cache marks", async () => {
    const body = await send(convo(3));
    const count = JSON.stringify(body).split("cache_control").length - 1;
    expect(count).toBeLessThanOrEqual(4);
  });
});
