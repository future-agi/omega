// A LangGraph run's `messages` as a read-only conversation: LangChain's serialized messages (a BaseMessage's JSON dump,
// or the older `lc` constructor form) mapped to what the transcript shows, pure.
import { describe, expect, it } from "vitest";
import type { StudioCheckpoint, StudioRunView } from "@omega/studio-protocol/client";
import { bridgeRunMessages, langChainTranscript } from "./langchain-messages.js";

describe("langChainTranscript", () => {
  it("maps human, ai and system messages with string content", () => {
    expect(langChainTranscript([
      { type: "system", content: "Be brief.", id: "s1" },
      { type: "human", content: "What is 2 + 2?", id: "h1" },
      { type: "ai", content: "4", id: "a1", tool_calls: [] }
    ])).toEqual([
      { kind: "system", key: "0:s1", text: "Be brief." },
      { kind: "user", key: "1:h1", text: "What is 2 + 2?" },
      { kind: "agent", key: "2:a1", text: "4", toolCalls: [] }
    ]);
  });

  it("joins text content blocks and shows an image block as a placeholder, never its source", () => {
    const [user, agent] = langChainTranscript([
      { type: "human", content: [{ type: "text", text: "Look at " }, { type: "image_url", image_url: { url: "https://example.test/cat.png" } }, "this"] },
      { type: "ai", content: [{ type: "text", text: "A cat." }, { type: "image", source_type: "base64", data: "AAAA" }] }
    ]);
    expect(user).toEqual({ kind: "user", key: "0", text: "Look at [image]this" });
    expect(agent).toMatchObject({ kind: "agent", text: "A cat.[image]" });
    expect(JSON.stringify([user, agent])).not.toContain("example.test");
    expect(JSON.stringify([user, agent])).not.toContain("AAAA");
  });

  it("shows inline base64 images apart from the text and keeps any other image block the placeholder", () => {
    const png = "data:image/png;base64,AAAA";
    const items = langChainTranscript([
      { type: "human", content: [{ type: "text", text: "Look" }, { type: "image_url", image_url: { url: png } }] },
      { type: "ai", content: [{ type: "text", text: "Seen" }, { type: "image", base64: "BBBB", mime_type: "image/jpeg" }] },
      { type: "ai", content: [{ type: "image", source: { type: "base64", media_type: "image/webp", data: "CCCC" } }] }
    ]);
    expect(items[0]).toMatchObject({ kind: "user", text: "Look", images: [{ mediaType: "image/png", src: png }] });
    expect(items[1]).toMatchObject({ kind: "agent", text: "Seen", images: [{ mediaType: "image/jpeg", src: "data:image/jpeg;base64,BBBB" }] });
    expect(items[2]).toMatchObject({ kind: "agent", images: [{ mediaType: "image/webp", src: "data:image/webp;base64,CCCC" }] });
    expect(JSON.stringify(items.map((item) => item.text))).not.toContain("[image]");
    const others = langChainTranscript([
      { type: "human", content: [{ type: "image_url", image_url: { url: "https://example.test/cat.png" } }] },
      { type: "human", content: [{ type: "image_url", image_url: { url: "data:image/svg+xml;base64,DDDD" } }] },
      { type: "ai", content: [{ type: "image", source_type: "base64", data: "AAAA" }] }
    ]);
    for (const item of others) {
      expect(item.text).toBe("[image]");
      expect("images" in item).toBe(false);
    }
    const json = JSON.stringify(others);
    for (const source of ["example.test", "DDDD", "AAAA"]) expect(json).not.toContain(source);
  });

  it("treats a streamed AIMessageChunk as the agent's message", () => {
    expect(langChainTranscript([{ type: "AIMessageChunk", content: "Hel", id: "run-1" }])).toEqual([
      { kind: "agent", key: "0:run-1", text: "Hel", toolCalls: [] }
    ]);
  });

  it("pairs a tool message with its call by tool_call_id", () => {
    const items = langChainTranscript([
      { type: "human", content: "Weather in Paris?" },
      { type: "ai", content: "", tool_calls: [{ name: "weather", args: { city: "Paris" }, id: "call_1", type: "tool_call" }] },
      { type: "tool", content: "18C and sunny", tool_call_id: "call_1", name: "weather", status: "success" },
      { type: "ai", content: "It is 18C and sunny." }
    ]);
    expect(items).toEqual([
      { kind: "user", key: "0", text: "Weather in Paris?" },
      { kind: "agent", key: "1", text: "", toolCalls: [{ id: "call_1", name: "weather", arguments: { city: "Paris" }, ok: true, result: "18C and sunny", error: null }] },
      { kind: "agent", key: "3", text: "It is 18C and sunny.", toolCalls: [] }
    ]);
  });

  it("marks a tool message with status error as the call's failure", () => {
    const [agent] = langChainTranscript([
      { type: "ai", content: "", tool_calls: [{ name: "weather", args: {}, id: "call_1" }] },
      { type: "tool", content: [{ type: "text", text: "city is required" }], tool_call_id: "call_1", status: "error" }
    ]);
    expect(agent).toMatchObject({ kind: "agent", toolCalls: [{ id: "call_1", ok: false, result: null, error: "city is required" }] });
  });

  it("keeps a call that has no result yet pending (a thread interrupted before its tools ran), not failed", () => {
    const [agent] = langChainTranscript([
      { type: "ai", content: "Checking.", tool_calls: [{ name: "refund", args: { order: 7 }, id: "call_9" }] }
    ]);
    expect(agent).toEqual({ kind: "agent", key: "0", text: "Checking.",
      toolCalls: [{ id: "call_9", name: "refund", arguments: { order: 7 }, ok: null, result: null, error: null }] });
  });

  it("shows a tool message whose call is not in the transcript as a tool result of its own", () => {
    expect(langChainTranscript([{ type: "tool", content: "42", tool_call_id: "gone", name: "lookup" }])).toEqual([
      { kind: "tool", key: "0", name: "lookup", text: "42", ok: true }
    ]);
  });

  it("reads the older lc constructor form and role-style dicts", () => {
    expect(langChainTranscript([
      { lc: 1, type: "constructor", id: ["langchain_core", "messages", "HumanMessage"], kwargs: { content: "hi", type: "human" } },
      { lc: 1, type: "constructor", id: ["langchain_core", "messages", "AIMessage"], kwargs: { content: "hello" } },
      { role: "user", content: "and you?" },
      { role: "assistant", content: "fine" }
    ]).map((item) => [item.kind, "text" in item ? item.text : ""])).toEqual([["user", "hi"], ["agent", "hello"], ["user", "and you?"], ["agent", "fine"]]);
  });

  it("skips unknown shapes without throwing, and reads only own fields", () => {
    const inherited = Object.create({ type: "human", content: "inherited" }) as object;
    const items = langChainTranscript([
      null, 7, "text", [], {}, { type: "function", content: "x" }, { type: "ai", content: { not: "text" } }, inherited,
      { type: "ai", content: "ok", tool_calls: [null, { name: 3 }, { name: "t", args: "not-json", id: "c1" }] },
      { type: "tool", tool_call_id: 5, content: "orphan without an id" }
    ]);
    expect(items).toEqual([
      { kind: "agent", key: "6", text: "", toolCalls: [] },
      { kind: "agent", key: "8", text: "ok", toolCalls: [{ id: "c1", name: "t", arguments: null, ok: null, result: null, error: null }] }
    ]);
    expect(langChainTranscript(undefined)).toEqual([]);
    expect(langChainTranscript({ messages: [] })).toEqual([]);
  });
});

describe("bridgeRunMessages", () => {
  const checkpoint = (state: StudioCheckpoint["state"]): StudioCheckpoint => ({
    id: "cp", phase: "finished", superstep: 0, createdAt: "2026-11-18T00:00:00.000Z", completedNodeIds: [], scheduledNodeIds: [],
    matchedEdgeIds: [], nextNodeIds: [], state
  });
  const view = (output: unknown, checkpoints: readonly StudioCheckpoint[] = []): StudioRunView => ({
    id: "run_1", workflowId: "bridge", traceId: "t", status: "succeeded", createdAt: "", updatedAt: "", startedAt: "", endedAt: null,
    output: output as StudioRunView["output"], supersteps: 1, steps: [], checkpoints, threadId: "thread_1", entryId: "graph"
  });
  const messages = [{ type: "human", content: "hi" }];

  it("reads the run's final values (a LangGraph run's output is its state)", () => {
    expect(bridgeRunMessages(view({ messages }))).toEqual(messages);
  });

  it("falls back to the newest checkpoint's values (a state edit)", () => {
    expect(bridgeRunMessages(view({ waiting: {} }, [checkpoint({ values: { messages: [] } }), checkpoint({ values: { messages } })]))).toEqual(messages);
  });

  it("never passes a turn's input off as the run's state (a waiting or failed run holds no values)", () => {
    expect(bridgeRunMessages(view({ waiting: {} }, [checkpoint({ input: { messages } })]))).toBeUndefined();
    expect(bridgeRunMessages(view({ error: "boom" }, [checkpoint({ input: { messages }, bridge: {} })]))).toBeUndefined();
  });

  it("is undefined for a run with no messages array", () => {
    expect(bridgeRunMessages(undefined)).toBeUndefined();
    expect(bridgeRunMessages(view({ answer: 4 }))).toBeUndefined();
    expect(bridgeRunMessages(view({ messages: "not a list" }))).toBeUndefined();
    expect(bridgeRunMessages(view(Object.create({ messages })))).toBeUndefined();
  });
});
