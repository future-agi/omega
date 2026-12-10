// An Omega agent run's state also carries `messages`, the turns a chat client reads, beside the Omega fields.
import { describe, expect, it } from "vitest";
import { withChatMessages } from "./chat-messages-state.js";

const agentNode = (id: string, content: string) => ({ id, agentId: "support", sessionId: "s", traceId: "t", content, toolResults: [] });

describe("withChatMessages", () => {
  it("adds the user turns of a messages input and the agent's answer, and keeps every Omega field", () => {
    const state = { input: { messages: [{ role: "user", content: "hi" }] }, nodes: { support: agentNode("run_1", "Echo: hi") }, steps: [], final: "Echo: hi" };
    expect(withChatMessages(state)).toEqual({
      ...state,
      messages: [{ type: "human", content: "hi", id: expect.any(String) }, { type: "ai", content: "Echo: hi", id: "run_1" }]
    });
  });

  it("reads a text input as one user turn, and accepts LangGraph's type and role names", () => {
    const text = withChatMessages({ input: "hi", nodes: { support: agentNode("run_1", "yo") } }) as { messages: unknown[] };
    expect(text.messages).toEqual([{ type: "human", content: "hi", id: expect.any(String) }, { type: "ai", content: "yo", id: "run_1" }]);
    const history = withChatMessages({
      input: { messages: [{ type: "human", content: "a" }, { role: "assistant", content: "b" }, { role: "user", content: "c" }] }, nodes: { support: agentNode("run_2", "d") }
    }) as { messages: Array<{ type: string; content: string }> };
    expect(history.messages.map((message) => [message.type, message.content])).toEqual([["human", "a"], ["ai", "b"], ["human", "c"], ["ai", "d"]]);
  });

  it("adds nothing before an agent has answered, and gives the last agent's answer when several answered", () => {
    const waiting = { input: "hi", nodes: { input: "hi" } };
    expect(withChatMessages(waiting)).toBe(waiting);
    const two = withChatMessages({ input: "hi", nodes: { a: agentNode("r1", "one"), b: agentNode("r2", "two") }, steps: [
      { nodeId: "a", status: "succeeded", superstep: 1 }, { nodeId: "b", status: "succeeded", superstep: 2 }] }) as { messages: Array<{ content: string }> };
    expect(two.messages.map((message) => message.content)).toEqual(["hi", "two"]);
  });

  it("leaves a state that is not an Omega agent run's, or already has `messages`, exactly as it is", () => {
    const native = { messages: [{ type: "human", content: "x" }], note: "n" };
    expect(withChatMessages(native)).toBe(native);
    const bridge = { prompt: "p", draft: "d" };
    expect(withChatMessages(bridge)).toBe(bridge);
    const bridged = { input: { messages: [{ role: "user", content: "hi" }] }, bridge: { entryId: "agent" } };
    expect(withChatMessages(bridged)).toBe(bridged);
    const own = { input: "hi", nodes: { a: agentNode("r", "x") }, messages: [] };
    expect(withChatMessages(own)).toBe(own);
    expect(withChatMessages(null)).toBe(null);
    expect(withChatMessages({ input: { n: 1 }, nodes: {} })).toEqual({ input: { n: 1 }, nodes: {} });
  });

  it("the same state gives the same ids every time", () => {
    const state = { input: "hi", nodes: { support: agentNode("run_1", "yo") } };
    expect(withChatMessages(state)).toEqual(withChatMessages(state));
  });

  it("follows the turns of the thread's earlier runs, in order, and gives a repeated input position its own id", () => {
    const first = withChatMessages({ input: "one", nodes: { support: agentNode("run_1", "A1") } }, [], "studio_1") as { messages: Array<{ id: string }> };
    const second = withChatMessages({ input: "two", nodes: { support: agentNode("run_2", "A2") } }, first.messages, "studio_2") as { messages: Array<{ type: string; content: string; id: string }> };
    expect(second.messages.map((message) => [message.type, message.content])).toEqual([["human", "one"], ["ai", "A1"], ["human", "two"], ["ai", "A2"]]);
    expect(new Set(second.messages.map((message) => message.id)).size).toBe(4);
    expect(second.messages.slice(0, 2)).toEqual(first.messages);
  });

  it("adds a message whose id is already there once: a resumed or joined run gives the same answer and the same client ids", () => {
    const first = withChatMessages({ input: { messages: [{ role: "user", content: "hi", id: "m1" }] }, nodes: { support: agentNode("run_1", "A1") } }, [], "studio_1") as { messages: unknown[] };
    const again = withChatMessages({ input: { messages: [{ role: "user", content: "hi", id: "m1" }] }, nodes: { support: agentNode("run_1", "A1") } }, first.messages, "studio_2") as { messages: Array<{ id: string }> };
    expect(again.messages.map((message) => message.id)).toEqual(["m1", "run_1"]);
  });

  it("a run's generated ids carry the run's id, so a thread keeps them when an earlier run is pruned", () => {
    const first = withChatMessages({ input: "one", nodes: { support: agentNode("run_1", "A1") } }, [], "studio_1") as { messages: Array<{ id: string }> };
    const state = { input: "two", nodes: { support: agentNode("run_2", "A2") } };
    const withFirst = withChatMessages(state, first.messages, "studio_2") as { messages: Array<{ id: string }> };
    const withoutFirst = withChatMessages(state, [], "studio_2") as { messages: Array<{ id: string }> };
    expect(withFirst.messages.slice(2)).toEqual(withoutFirst.messages);
  });

  it("a client message id that an earlier answer used does not drop the user's turn", () => {
    const earlier = [{ type: "ai", content: "A1", id: "shared" }];
    const state = { input: { messages: [{ role: "user", content: "hi", id: "shared" }] }, nodes: { support: agentNode("run_2", "A2") } };
    const merged = withChatMessages(state, earlier, "studio_2") as { messages: Array<{ type: string; content: string; id: string }> };
    expect(merged.messages.map((message) => [message.type, message.content])).toEqual([["ai", "A1"], ["human", "hi"], ["ai", "A2"]]);
    expect(new Set(merged.messages.map((message) => message.id)).size).toBe(3);
  });
});
