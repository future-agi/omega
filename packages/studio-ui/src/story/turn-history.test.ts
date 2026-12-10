// A chat turn's history (STUDIO-10X §6.4 "Chat for workflows"): every turn shown above, oldest first, as the person's
// message and the answer it got; a turn with no answer gives only what was asked; an input that holds its own history is
// sent as it is.
import { describe, expect, it } from "vitest";
import type { StudioRunView } from "@omega/studio-protocol/client";
import { turnHistory, withHistory } from "./turn-history.js";

const turn = (message: string, status: string, output?: unknown) => ({
  view: { status, output, steps: [{ nodeId: "input", kind: "input", input: { message } }] } as unknown as StudioRunView
});

describe("turnHistory", () => {
  it("gives each turn's message and its answer, oldest first, the answer read as text (never the runtime record)", () => {
    const history = turnHistory([
      turn("My order A-1001 never arrived", "succeeded", { content: "Sorry: order A-1001 was lost.", agentId: "x", traceId: "trace_1" }),
      turn("Is it refundable?", "failed"),
      { view: undefined },
      turn("Thanks", "succeeded", "You're welcome.")
    ], "message");
    expect(history).toEqual([
      { role: "user", content: "My order A-1001 never arrived" }, { role: "assistant", content: "Sorry: order A-1001 was lost." },
      { role: "user", content: "Is it refundable?" },
      { role: "user", content: "Thanks" }, { role: "assistant", content: "You're welcome." }
    ]);
  });

  it("reads a chat turn's own message without its history, so the history never nests", () => {
    const second = { view: { status: "succeeded", output: "Refunded.", steps: [{ nodeId: "input", kind: "input",
      input: { message: "Can you refund it instead?", messages: [{ role: "user", content: "earlier" }] } }] } as unknown as StudioRunView };
    expect(turnHistory([second], "message")).toEqual([{ role: "user", content: "Can you refund it instead?" }, { role: "assistant", content: "Refunded." }]);
  });
});

describe("withHistory", () => {
  const history = [{ role: "user" as const, content: "My order A-1001 never arrived" }];
  it("adds the history to the composer's input under the agent's field", () => {
    expect(withHistory({ message: "Can you refund it instead?" }, history, "messages"))
      .toEqual({ message: "Can you refund it instead?", messages: history });
  });
  it("leaves the input as it is on a first turn, for an agent that takes no history, or when the input holds its own", () => {
    expect(withHistory({ message: "Hi" }, [], "messages")).toEqual({ message: "Hi" });
    expect(withHistory({ message: "Hi" }, history, undefined)).toEqual({ message: "Hi" });
    const own = { message: "Hi", messages: [] };
    expect(withHistory(own, history, "messages")).toBe(own);
    expect(withHistory("text", history, "messages")).toBe("text");
  });
});

describe("withListHistory", () => {
  it("puts the conversation's earlier messages in front of the message list being sent", async () => {
    const { withListHistory } = await import("./turn-history.js");
    const earlier = [{ role: "user" as const, content: "Hi" }, { role: "assistant" as const, content: "Hello" }];
    expect(withListHistory({ messages: [{ role: "user", content: "And my order?" }] }, earlier, "messages"))
      .toEqual({ messages: [...earlier, { role: "user", content: "And my order?" }] });
    // Nothing earlier: as it was. No list under the key: as it was.
    expect(withListHistory({ messages: [{ role: "user", content: "Hi" }] }, [], "messages")).toEqual({ messages: [{ role: "user", content: "Hi" }] });
    expect(withListHistory({ question: "Hi" }, earlier, "messages")).toEqual({ question: "Hi" });
  });
});
