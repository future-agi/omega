import { describe, expect, it } from "vitest";
import { ChatCompletionsCompatibleProvider } from "./models.js";
import type { JsonObject, ModelRequest } from "./types.js";

const endpoint = "https://openrouter.ai/api/v1";
const request: ModelRequest = {
  agent: { id: "attribution-agent", name: "Not a user", instructions: "Reply briefly." },
  messages: [{ role: "user", content: "Not a session" }], tools: [], modalities: ["text"]
};
const attribution = { user: "explicit-user", sessionId: "explicit-session" };
const baseline = { model: "fixture", messages: [{ role: "user", content: "Not a session" }] };
const wire = { user: attribution.user, session_id: attribution.sessionId };

function attributed(value: unknown = attribution): ModelRequest {
  return { ...request, openRouterAttribution: value } as ModelRequest;
}

function fixture(baseUrl = endpoint, wait?: () => Promise<void>) {
  const bodies: JsonObject[] = [];
  const provider = new ChatCompletionsCompatibleProvider({
    id: "openrouter:fixture", model: "fixture", baseUrl,
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as JsonObject;
      bodies.push(body);
      await wait?.();
      return body.stream === true
        ? new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
        : Response.json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
    }
  });
  return { provider, bodies };
}

async function invoke(provider: ChatCompletionsCompatibleProvider, input: ModelRequest, stream = false) {
  if (!stream) return provider.generate(input);
  for await (const event of provider.stream(input)) void event;
}

describe("explicit OpenRouter request attribution", () => {
  it("ignores identifiers and reasoning inherited from Object.prototype", async () => {
    const proto = Object.prototype as Record<string, unknown>;
    try {
      proto.user = "inherited-user"; proto.sessionId = "inherited-session"; proto.effort = "high";
      const { provider, bodies } = fixture();
      await invoke(provider, attributed({}));
      // toHaveProperty follows the (polluted) prototype chain; the wire body's own keys are what is sent.
      expect(Object.hasOwn(bodies[0]!, "user")).toBe(false);
      expect(Object.hasOwn(bodies[0]!, "session_id")).toBe(false);
      const reasoned = new ChatCompletionsCompatibleProvider({
        id: "openrouter:fixture", model: "fixture", baseUrl: endpoint, openRouter: { reasoning: { exclude: true } },
        fetch: async (_url, init) => { bodies.push(JSON.parse(String(init?.body)) as JsonObject); return Response.json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }); }
      } as ConstructorParameters<typeof ChatCompletionsCompatibleProvider>[0]);
      await reasoned.generate(request);
      expect(bodies[1]?.reasoning).toEqual({ exclude: true });
    } finally {
      delete proto.user; delete proto.sessionId; delete proto.effort;
    }
  });

  it("serializes explicit user and session_id at root", async () => {
    for (const baseUrl of [endpoint, `${endpoint}/`]) {
      const { provider, bodies } = fixture(baseUrl);
      await invoke(provider, attributed());
      await invoke(provider, attributed(), true);
      expect(bodies[0]).toEqual({ ...baseline, ...wire });
      expect(bodies[1]).toEqual({ ...baseline, ...wire, stream: true, stream_options: { include_usage: true } });
      await invoke(provider, attributed({ user: "u".repeat(128) }));
      await invoke(provider, attributed({ sessionId: "s".repeat(256) }));
      expect(bodies[2]).toEqual({ ...baseline, user: "u".repeat(128) });
      expect(bodies[3]).toEqual({ ...baseline, session_id: "s".repeat(256) });
    }
  });

  it("does not forward arbitrary run metadata", async () => {
    const { provider, bodies } = fixture();
    const metadata = { user: "metadata-user", sessionId: "metadata-session", openRouterAttribution: { user: "metadata-nested" }, private: "never-send" };
    await provider.generate({ ...attributed({ ...attribution, metadata, extra: "never-send" }), metadata });
    await provider.generate({ ...request, metadata });
    expect(bodies[0]).toEqual({ ...baseline, ...wire });
    expect(bodies[1]).toEqual(baseline);
  });

  it("isolates attribution across concurrent requests using one provider", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let arrivals = 0;
    const { provider, bodies } = fixture(endpoint, async () => {
      if (++arrivals === 2) release?.();
      await gate;
    });
    await Promise.all([
      provider.generate(attributed({ user: "first", sessionId: "session-first" })),
      invoke(provider, attributed({ user: "second", sessionId: "session-second" }), true)
    ]);
    expect(bodies).toEqual(expect.arrayContaining([
      { ...baseline, user: "first", session_id: "session-first" },
      { ...baseline, user: "second", session_id: "session-second", stream: true, stream_options: { include_usage: true } }
    ]));
  });

  it("rejects oversized identifiers before fetch", async () => {
    for (const stream of [false, true]) for (const [field, max] of [["user", 128], ["sessionId", 256]] as const) {
      for (const value of ["private-value".repeat(max), "", "   ", 12, null]) {
        const { provider, bodies } = fixture();
        await expect(invoke(provider, attributed({ [field]: value }), stream)).rejects.toThrow(
          new RegExp(`^openRouterAttribution\\.${field} must be a non-empty string of at most ${max} characters\\.$`)
        );
        expect(bodies).toHaveLength(0);
      }
    }
    for (const value of [null, [], "private-value"]) {
      const { provider, bodies } = fixture();
      await expect(provider.generate(attributed(value))).rejects.toThrow("openRouterAttribution must be an object.");
      expect(bodies).toHaveLength(0);
    }
  });

  it("omits attribution on non-OpenRouter endpoints", async () => {
    const direct = fixture();
    await direct.provider.generate(attributed());
    expect(direct.bodies[0]).toEqual({ ...baseline, ...wire });
    for (const baseUrl of ["https://compatible.example/v1", `${endpoint}/proxy`, "https://openrouter.ai.example/api/v1", "http://openrouter.ai/api/v1"]) {
      const { provider, bodies } = fixture(baseUrl);
      await provider.generate(attributed());
      await provider.generate(attributed(null));
      expect(bodies).toEqual([baseline, baseline]);
    }
  });

  it("omission preserves the current request body", async () => {
    const { provider, bodies } = fixture();
    await provider.generate(attributed());
    await provider.generate(request);
    await provider.generate(attributed({}));
    expect(bodies).toEqual([{ ...baseline, ...wire }, baseline, baseline]);
  });
});
