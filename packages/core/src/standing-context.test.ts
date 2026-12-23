import { describe, expect, it } from "vitest";
import { estimateContextTokens } from "./context-budget.js";
import {
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  RuntimeContextManager,
  ToolRegistry,
  defineTool,
  type ModelRequest,
} from "./index.js";
import type { Message, ModelProvider } from "./types.js";

const thresholds = {
  compactAtTokenFraction: 0.7,
  consolidateAtEpisodicPressure: 10_000,
  stuckRepeatCount: 3,
  stallTurns: 10_000,
  maxFreshStarts: 3,
};
const PIN = `Pinned context:\n${Array.from({ length: 300 }, (_, i) => `line ${i} of the pinned file`).join("\n")}`;
const pin: Message = {
  role: "user",
  content: PIN,
  metadata: { omegaContextPinned: true, omegaStableCacheBreakpoint: true },
};
const system: Message = { role: "system", content: "Keep state" };
/** What a chat moves out of the system prompt for one turn, so that the files stand in front of it. */
const turnContext: Message = {
  role: "system",
  content: "Project memory blocks: ship the demo",
  metadata: { omegaTurnHint: true, omegaSyntheticTurn: "turn-context" },
};
const anchor = { systemPrompt: "Keep state", goal: "Continue", constraints: [] };
const conversation = (count: number): Message[] =>
  Array.from(
    { length: count },
    (_, i): Message => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `turn ${i}: ${"word ".repeat(240)}`,
    }),
  );
const manager = (windowMax: number, engageMinTokens?: number) =>
  new RuntimeContextManager({
    thresholds,
    windowMax,
    ...(engageMinTokens === undefined ? {} : { engageMinTokens }),
  });

describe("standing context (a pinned message that is also a stable cache breakpoint)", () => {
  it("goes whole and right behind the system prompt, however full the window is", async () => {
    for (const count of [1, 9, 41]) {
      const { turnMessages } = await manager(12_000).assemble({
        turn: 1,
        anchor,
        messages: [system, pin, ...conversation(count)],
      });
      expect(turnMessages[0]!.role).toBe("system");
      expect(turnMessages[1]!.content).toBe(PIN);
      expect(turnMessages.filter((message) => message.content === PIN)).toHaveLength(1);
      expect(turnMessages.at(-1)!.content).toBe(conversation(count).at(-1)!.content);
    }
  });

  it("is counted, so older turns get only the room it leaves", async () => {
    // The files take more than half of the window, as several pinned files of a long chat do.
    const files = { ...pin, content: PIN.repeat(8) };
    const windowMax = Math.ceil(estimateContextTokens([files]) * 1.3);
    const result = await manager(windowMax, 1_000_000).assemble({
      turn: 1,
      anchor,
      messages: [system, files, ...conversation(41)],
    });
    expect(result.evictedCount).toBeGreaterThan(0);
    expect(result.turnMessages.some((message) => message.content === files.content)).toBe(true);
    expect(estimateContextTokens(result.turnMessages)).toBeLessThanOrEqual(windowMax);
    expect(result.estTokens).toBeGreaterThan(estimateContextTokens([files]));
  });

  it("leaves a pinned message without the breakpoint, such as a compaction summary, where it was", async () => {
    const summary: Message = {
      role: "user",
      content: "[SUMMARY]\nEarlier work.",
      metadata: { omegaContextPinned: true },
    };
    const { turnMessages } = await manager(100_000).assemble({
      turn: 1,
      anchor,
      messages: [system, ...conversation(3), summary, ...conversation(1)],
    });
    expect(turnMessages.slice(0, 3).map((message) => message.role)).toEqual([
      "system",
      "developer",
      "user",
    ]);
    expect(turnMessages[2]!.content).toBe(summary.content);
  });

  it("comes with the turn's context and recalled memory, also when the messages that carried them are cut", async () => {
    const recalled = `<recalled-memory>\nMemory context:\n${"The codename is heron.\n".repeat(200)}</recalled-memory>`;
    const request: Message = { role: "user", content: `${recalled}\n\nRead the ledgers.` };
    const work = (steps: number) =>
      Array.from({ length: steps }, (_, i): Message[] => [
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: `c${i}`, name: "read", arguments: { part: i } }],
        },
        { role: "tool", content: `part ${i} ${"word ".repeat(300)}`, toolCallId: `c${i}` },
      ]).flat();
    const texts = (messages: readonly Message[]) =>
      messages.map((message) => String(message.content));
    for (const [steps, cut] of [
      [1, false],
      [40, true],
    ] as const) {
      const { turnMessages, evictedCount, estTokens } = await manager(16_000).assemble({
        turn: 1,
        anchor,
        messages: [system, pin, ...conversation(2), turnContext, request, ...work(steps)],
      });
      expect(evictedCount > 0).toBe(cut);
      expect(turnMessages.includes(request)).toBe(!cut);
      const sent = texts(turnMessages);
      expect(sent.filter((text) => text === turnContext.content)).toHaveLength(1);
      expect(sent.filter((text) => text.includes(recalled))).toHaveLength(1);
      if (!cut) continue;
      expect(estTokens).toBeGreaterThan(estimateContextTokens(turnMessages) * 0.95);
      expect(sent.slice(1, 4)).toEqual([PIN, turnContext.content, recalled]);
      // The record of what was dropped names the user's words, not the block in front of them.
      const record = sent.find((text) => text.startsWith("[EARLIER IN THIS TASK]"));
      expect(record).toContain("- Read the ledgers.");
      expect(record).not.toContain("recalled-memory");
    }
  });

  it.each([
    ["a conversation", conversation(2)],
    ["one request", [] as Message[]],
  ])(
    "is still sent, with the turn's context, after a fresh start in %s",
    async (_name, earlier) => {
      const seen: ModelRequest[] = [];
      const provider: ModelProvider = {
        id: "spin-fixture",
        supports: ["text"],
        async generate(request) {
          seen.push({ ...request, messages: [...request.messages] });
          return seen.length <= 2
            ? {
                content: "Spinning.",
                toolCalls: [{ id: `spin_${seen.length}`, name: "spin", arguments: { q: "same" } }],
              }
            : { content: "Done." };
        },
      };
      const trace = new InMemoryTraceSink();
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(provider),
        tools: new ToolRegistry().register(
          defineTool({
            name: "spin",
            description: "Does nothing.",
            inputSchema: { type: "object", properties: { q: { type: "string" } } },
            async execute() {
              return { ok: true, value: "constant" };
            },
          }),
        ),
        trace,
        maxTurns: 8,
        contextManager: new RuntimeContextManager({
          thresholds: {
            ...thresholds,
            compactAtTokenFraction: 0.99,
            stuckRepeatCount: 2,
            maxFreshStarts: 1,
          },
          windowMax: 100_000,
        }),
      });
      await runtime.run(
        {
          id: "atlas",
          name: "Atlas",
          instructions: "Answer.",
          model: provider.id,
          tools: ["spin"],
          sandbox: { mode: "none" },
        },
        { input: "Status?", history: [pin, ...earlier, turnContext] },
      );
      expect(trace.events.filter((event) => event.kind === "context.fresh_start")).toHaveLength(1);
      for (const request of seen) {
        expect(request.messages[0]!.role).toBe("system");
        expect(request.messages[1]!.content).toBe(PIN);
        expect(request.messages.filter((message) => message.content === PIN)).toHaveLength(1);
        expect(
          request.messages.filter((message) => message.content === turnContext.content),
        ).toHaveLength(1);
      }
    },
  );
});
