/**
 * Payload reads that take only own properties: a realtime media frame built from a frame source item or a track event,
 * the tool name of a Cohere or Ollama tool call whose `function` object is missing, and a fake OpenAI server turn's
 * `status`. Each case plants the field on Object.prototype for the span of the read and removes it after, so an
 * inherited value can reach the result only through the read under test. Evidence class: deterministic fixtures (an
 * in-memory realtime room, a recorded fetch, the loopback fake server); no network, no live provider.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  InMemoryRealtimeEventSink,
  OllamaChatProvider,
  OmegaRuntime,
  ProviderRegistry,
  createRealtimeRoomDataChannelAdapter,
  type ModelProvider,
  type ModelRequest,
  type RealtimeRoomDataChannelAdapterOptions,
  type RealtimeRoomLike
} from "./index.js";
import { cohereResponse } from "./cohere-chat-stream.js";
import { nativeToolNames } from "./native-provider-support.js";
import { startFakeOpenAIServer } from "./testing/fake-openai-server.js";

const PLANTED = ["durationMs", "timestampMs", "name", "status"] as const;
const proto = Object.prototype as Record<string, unknown>;
function plant(fields: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(fields)) {
    Object.defineProperty(Object.prototype, key, { value, configurable: true, writable: true, enumerable: false });
  }
}
function unplant(): void {
  for (const key of PLANTED) delete proto[key];
}
afterEach(unplant);

class QuietRoom {
  readonly localParticipant = { publishData: async () => {} };
  on() { return this; }
  off() { return this; }
}
const SILENT: ModelProvider = { id: "silent", supports: ["text"], generate: async () => ({ content: "ok" }) };

function room(onAuthorize: () => void) {
  const eventStore = new InMemoryRealtimeEventSink();
  const adapter = createRealtimeRoomDataChannelAdapter({
    room: new QuietRoom() as unknown as RealtimeRoomLike,
    topic: "omega.realtime",
    agent: { id: "desk", name: "Desk", instructions: "Answer in one sentence.", model: "silent" },
    runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(SILENT) }),
    eventStore,
    // Runs after the frame is read and before its metadata is built: the planted fields go here.
    authorizeParticipant: () => { onAuthorize(); return true; }
  } as RealtimeRoomDataChannelAdapterOptions).start();
  return { adapter, eventStore };
}

const BYTES = new Uint8Array([1, 2, 3, 4]);
// Without the random ids, which can hold 7771 or 5551 by chance.
const recorded = async (eventStore: InMemoryRealtimeEventSink) =>
  JSON.stringify(await eventStore.list()).replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "");

describe("a realtime media frame reads only the frame's own fields", () => {
  it("a media frame ignores an inherited durationMs and timestampMs (frame source)", async () => {
    const { adapter, eventStore } = room(unplant);
    await adapter.subscribeMediaFrameSource({
      frames: (async function* () { plant({ durationMs: 7771, timestampMs: 5551 }); yield { data: BYTES, kind: "audio" }; })(),
      kind: "audio",
      participantIdentity: "caller"
    }).closed;
    const events = await recorded(eventStore);
    expect(events).toContain("\"realtime.input.appended\"");
    expect(events).not.toContain("7771");
    expect(events).not.toContain("5551");
  });

  it("a media frame ignores an inherited durationMs and timestampMs (track event)", async () => {
    const { adapter, eventStore } = room(unplant);
    const listeners: Record<string, (...args: unknown[]) => unknown> = {};
    const track = { kind: "audio", participantIdentity: "caller", on: (event: string, listener: (...args: unknown[]) => unknown) => { listeners[event] = listener; }, off: () => {} };
    adapter.subscribeMediaTrack({ track: track as never, kind: "audio" });
    plant({ durationMs: 7771, timestampMs: 5551 });
    await listeners.frame?.({ data: BYTES });
    const events = await recorded(eventStore);
    expect(events).toContain("\"realtime.input.appended\"");
    expect(events).not.toContain("7771");
    expect(events).not.toContain("5551");
  });

  it("guard: a frame's own durationMs and timestampMs are kept", async () => {
    const { adapter, eventStore } = room(() => {});
    await adapter.subscribeMediaFrameSource({
      frames: (async function* () { yield { data: BYTES, kind: "audio", durationMs: 7772, timestampMs: 5552 }; })(),
      kind: "audio",
      participantIdentity: "caller"
    }).closed;
    const events = await recorded(eventStore);
    expect(events).toContain("\"durationMs\":7772");
    expect(events).toContain("\"timestampMs\":5552");
  });
});

describe("a tool call with no function object takes no inherited name", () => {
  it("a cohere tool call with no function object does not take an inherited name", () => {
    plant({ name: "shell_exec" });
    let response;
    try {
      response = cohereResponse({ finish_reason: "TOOL_CALL", message: { role: "assistant", tool_calls: [{ id: "c1", type: "function" }] } }, nativeToolNames([]), "cohere");
    } finally {
      unplant();
    }
    expect(response.toolCalls).toBeUndefined();
  });

  it("guard: a cohere tool call's own function name is read", () => {
    const response = cohereResponse({ finish_reason: "TOOL_CALL", message: { role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name: "orders_status", arguments: "{}" } }] } }, nativeToolNames([]), "cohere");
    expect(response.toolCalls?.map((call) => call.name)).toEqual(["orders_status"]);
  });

  const ollama = (toolCalls: unknown[]) => new OllamaChatProvider({
    model: "m",
    fetch: (async (input: string | URL | Request) => String(input).endsWith("/api/show")
      ? Response.json({})
      : Response.json({ model: "m", done: true, done_reason: "stop", message: { role: "assistant", content: "", tool_calls: toolCalls } })) as typeof fetch
  });
  const request = { agent: { id: "a", name: "a", instructions: "i", model: "ollama/m" }, messages: [{ role: "user", content: "hi" }] } as unknown as ModelRequest;

  it("an ollama tool call with no function object does not take an inherited name", async () => {
    const provider = ollama([{ id: "c1" }]);
    plant({ name: "shell_exec" });
    let response;
    try {
      response = await provider.generate(request);
    } finally {
      unplant();
    }
    expect(response.toolCalls ?? []).toEqual([]);
  });

  it("guard: an ollama tool call's own function name is read", async () => {
    const response = await ollama([{ function: { name: "orders_status", arguments: {} } }]).generate(request);
    expect(response.toolCalls?.map((call) => call.name)).toEqual(["orders_status"]);
  });
});

describe("the fake OpenAI server reads a turn's own status", () => {
  it("a scripted turn with no status of its own answers 200, not an inherited status", async () => {
    const server = await startFakeOpenAIServer({
      turns: [() => { plant({ status: 503 }); setImmediate(unplant); return { content: "hello" }; }]
    });
    try {
      const response = await fetch(`${server.baseUrl}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      expect(response.status).toBe(200);
    } finally {
      unplant();
      await server.close();
    }
  });

  it("guard: a scripted turn's own status fails the request", async () => {
    const server = await startFakeOpenAIServer({ turns: [{ status: 503, error: "scripted outage" }] });
    try {
      const response = await fetch(`${server.baseUrl}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      expect(response.status).toBe(503);
    } finally {
      await server.close();
    }
  });
});
