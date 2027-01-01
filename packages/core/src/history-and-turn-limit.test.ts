import { describe, expect, it } from "vitest";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { defineTool, ToolRegistry } from "./tools.js";
import type { AgentSpec, Message, ModelProvider, ModelRequest } from "./types.js";

const agent: AgentSpec = {
  id: "a",
  name: "a",
  model: "m",
  instructions: "s",
  tools: ["look"],
} as AgentSpec;

/** A runtime whose model looks `looks` times before it answers, and what it was sent. */
function runtimeWith(looks: number, maxTurns: number) {
  const sent: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "m",
    supports: ["text"],
    generate: async (request: ModelRequest) => {
      // What a provider does with every request first.
      JSON.stringify(request.messages);
      sent.push(request);
      return sent.length <= looks
        ? {
            content: "",
            toolCalls: [{ id: `c${sent.length}`, name: "look", arguments: { n: sent.length } }],
          }
        : { content: "done" };
    },
  } as unknown as ModelProvider;
  const tools = new ToolRegistry();
  tools.register(
    defineTool({
      name: "look",
      description: "look",
      inputSchema: { type: "object", properties: {} },
      execute: async (input) => ({ saw: (input as { n: number }).n }),
    }),
  );
  return {
    sent,
    runtime: new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools,
      maxTurns,
    } as never),
  };
}

describe("a broken old chat", () => {
  it("goes on: what cannot be sent is left out, and each call has its result", async () => {
    const { sent, runtime } = runtimeWith(0, 4);
    const itself: Record<string, unknown> = {};
    itself.self = itself;
    const history = [
      { role: "tool", toolCallId: "gone", content: "orphan" },
      { role: "human", content: "first" },
      {
        role: "assistant",
        content: null,
        toolCalls: [{ id: "c1", name: "look", arguments: '{"n":1}' }],
      },
      { role: "user", content: [{ type: "event", name: "tick", payload: itself }] },
    ] as unknown as Message[];
    const output = await runtime.run(agent, { input: "go on", history });
    expect(output.content).toBe("done");
    const messages = sent[0]!.messages.filter((message) => message.role !== "system");
    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "user",
      "user",
    ]);
    expect(messages[1]!.toolCalls).toEqual([{ id: "c1", name: "look", arguments: { n: 1 } }]);
    expect(messages[2]).toMatchObject({
      toolCallId: "c1",
      content: expect.stringContaining("No result was recorded"),
    });
    expect(history).toHaveLength(4);
  });
});

describe("a run with a turn limit", () => {
  it("is told at 75% and at 90% how many turns are left, and then as before", async () => {
    const { sent, runtime } = runtimeWith(39, 40);
    await runtime.run(agent, { input: "work" });
    const notices = sent.flatMap(({ messages }, turn) =>
      messages
        .filter(
          (message) =>
            typeof message.content === "string" && message.content.startsWith("[BUDGET]"),
        )
        .map((message) => `${turn}: ${String(message.content).slice(9, 34)}`),
    );
    expect(notices.slice(0, 2)).toEqual([
      "30: 30 of 40 turns are used, ",
      "36: 36 of 40 turns are used, ",
    ]);
    expect(notices.slice(2).map((notice) => notice.split(":")[0])).toEqual(["38", "39"]);
  });
});
