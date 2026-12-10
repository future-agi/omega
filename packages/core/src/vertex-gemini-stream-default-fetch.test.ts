import net from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { markTestFetch } from "./test-fetch-mark.js";
import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";
import type { ModelRequest } from "./types.js";

// Which fetch does a provider built without one send its model calls with? Omega's transport (createModelHttpFetch,
// node:https) opens its own socket, so each test replaces net.Socket#connect with a refusal: a call that reaches the
// transport fails with that refusal, offline, and a call that a stand-in answers never opens a socket.
const TRANSPORT_REFUSED = "test: Omega's model transport opened its socket";
const MODEL_URL = "https://aiplatform.googleapis.com/v1/projects/p/locations/global/publishers/google/models/gemini-3.5-flash";

function request(): ModelRequest {
  return {
    agent: { id: "a", name: "a", instructions: "sys", model: "vertex:gemini-3.5-flash", tools: [] },
    messages: [{ role: "user", content: "hi" }],
    tools: [],
    modalities: ["text"]
  } as ModelRequest;
}

const build = () =>
  createVertexGeminiStreamingProvider({ project: "p", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "t" });

/** The messages of `error`, its `cause`, the cause's `cause`, and so on. */
function errorChain(error: unknown): string {
  const messages: string[] = [];
  for (let current = error; current instanceof Error; current = current.cause) messages.push(current.message);
  return messages.join(" <- ");
}

/** True when generate() went to Omega's transport: the refused socket is in its failure's cause chain. */
async function sentThroughTransport(provider: ReturnType<typeof build>): Promise<boolean> {
  const failure = await provider.generate(request()).then(() => undefined, (error: unknown) => error);
  return errorChain(failure).includes(TRANSPORT_REFUSED);
}

/** A Vertex stand-in that records each model call with its bearer token. */
function standIn(seen: string[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push(`${String(input)} ${new Headers(init?.headers).get("authorization")}`);
    const chunk = { candidates: [{ content: { role: "model", parts: [{ text: "stand-in" }] }, finishReason: "STOP" }] };
    return String(input).endsWith("?alt=sse")
      ? new Response(`data: ${JSON.stringify(chunk)}\n\n`, { headers: { "content-type": "text/event-stream" } })
      : new Response(JSON.stringify(chunk));
  }) as typeof fetch;
}

describe("createVertexGeminiStreamingProvider without a fetch", () => {
  const loadedFetch = globalThis.fetch;
  const loadedConnect = net.Socket.prototype.connect;
  beforeEach(() => {
    net.Socket.prototype.connect = function refuse(): never {
      throw new Error(TRANSPORT_REFUSED);
    } as typeof loadedConnect;
  });
  afterEach(() => {
    globalThis.fetch = loadedFetch;
    net.Socket.prototype.connect = loadedConnect;
  });

  it("sends model calls with Omega's transport while globalThis.fetch is Node's own", async () => {
    expect(await sentThroughTransport(build())).toBe(true);
  });

  it("keeps Omega's transport when an application wraps globalThis.fetch after Omega loaded, as Sentry, OpenTelemetry, Datadog and Next.js do", async () => {
    // Honouring an unmarked wrapper would bring back the global fetch's 300 s limit on a silent response.
    let wrapperCalls = 0;
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      wrapperCalls += 1;
      return original(input, init);
    }) as typeof fetch;
    expect(await sentThroughTransport(build())).toBe(true);
    expect(wrapperCalls).toBe(0);
  });

  it("sends generate() and stream() to a marked test stand-in installed as globalThis.fetch, with the bearer token", async () => {
    const seen: string[] = [];
    globalThis.fetch = markTestFetch(standIn(seen));
    const provider = build();
    expect((await provider.generate(request())).content).toBe("stand-in");
    let streamed = "";
    for await (const event of provider.stream!(request())) {
      if (event.kind === "model.stream.delta") streamed += event.content;
    }
    expect(streamed).toBe("stand-in");
    expect(seen).toEqual([`${MODEL_URL}:generateContent Bearer t`, `${MODEL_URL}:streamGenerateContent?alt=sse Bearer t`]);
  });

  it("chooses when the provider is built: one built before a marked stand-in is installed keeps Omega's transport", async () => {
    const builtBefore = build();
    const seen: string[] = [];
    globalThis.fetch = markTestFetch(standIn(seen));
    expect(await sentThroughTransport(builtBefore)).toBe(true);
    expect(seen).toEqual([]);
    // A provider built now, while the marked stand-in is installed, calls it.
    expect((await build().generate(request())).content).toBe("stand-in");
    expect(seen).toEqual([`${MODEL_URL}:generateContent Bearer t`]);
  });
});
