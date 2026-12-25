import { describe, expect, it } from "vitest";
import {
  defineTool,
  estimateContextTokens,
  InMemoryTraceSink,
  isPinnedSummaryMessage,
  type Message,
  type ModelProvider,
  type ModelRequest,
  OmegaRuntime,
  ORGANIZED_COMPACTION_PINNED_METADATA_KEY,
  ProviderRegistry,
  RuntimeContextManager,
  ToolRegistry,
} from "./index.js";

const WINDOW = 20_000;
const BUDGET = WINDOW * 0.6;
const turns: Message[] = Array.from({ length: 40 }, (_, index) => ({
  role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
  content: `turn ${index} ${"synthetic harbour line ".repeat(90)}`,
}));
const pinnedSummary = (chars: number): Message => ({
  role: "user",
  content: `Summary. ${"s".repeat(chars)}`,
  metadata: { [ORGANIZED_COMPACTION_PINNED_METADATA_KEY]: true },
});

const assemble = (summary?: Message) =>
  new RuntimeContextManager({ windowMax: WINDOW, engageMinTokens: 1_000 }).assemble({
    messages: [
      { role: "system", content: "Help." },
      ...(summary === undefined ? [] : [summary]),
      ...turns,
    ],
    anchor: { systemPrompt: "Help.", goal: "Survey the harbour.", constraints: [] },
    turn: 1,
  });

describe("RuntimeContextManager.assemble with a pinned summary", () => {
  it("counts the summary in the budget of the messages it keeps", async () => {
    const plain = await assemble();
    const pinned = await assemble(pinnedSummary(12_000));
    expect(pinned.turnMessages.filter(isPinnedSummaryMessage)).toHaveLength(1);
    expect(pinned.turnMessages.at(-1)).toEqual(turns.at(-1));
    expect(pinned.budgetTokens).toBeLessThan(plain.budgetTokens! - 2_900);
    expect(pinned.estTokens).toBeGreaterThan(3_000);
    const kept = pinned.turnMessages.filter((message) =>
      turns.some((turn) => turn.content === message.content),
    );
    expect(estimateContextTokens([...kept, pinnedSummary(12_000)])).toBeLessThanOrEqual(BUDGET);
  });

  it("keeps half of the budget for the conversation beside a very large summary", async () => {
    const pinned = await assemble(pinnedSummary(60_000));
    expect(pinned.budgetTokens).toBe(Math.floor((await assemble()).budgetTokens! / 2));
    expect(pinned.turnMessages.at(-1)).toEqual(turns.at(-1));
  });
});

describe("a fresh start of a run", () => {
  const spin = defineTool({
    name: "spin",
    description: "Does nothing.",
    inputSchema: { type: "object", properties: { q: { type: "string" } } },
    async execute() {
      return { ok: true, value: "constant" };
    },
  });
  const lastRequest = async (metadata: Message["metadata"]): Promise<ModelRequest> => {
    const seen: ModelRequest[] = [];
    const provider: ModelProvider = {
      id: "spin-probe",
      supports: ["text"] as const,
      async generate(request: ModelRequest) {
        seen.push(request);
        return seen.length <= 2
          ? {
              content: "Again.",
              toolCalls: [{ id: `s_${seen.length}`, name: "spin", arguments: { q: "same" } }],
            }
          : { content: "Done." };
      },
    };
    const trace = new InMemoryTraceSink();
    await new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(spin),
      trace,
      maxTurns: 8,
      contextManager: new RuntimeContextManager({
        thresholds: {
          compactAtTokenFraction: 0.99,
          consolidateAtEpisodicPressure: 1_000_000,
          stuckRepeatCount: 2,
          stallTurns: 1_000_000,
          maxFreshStarts: 1,
        },
        windowMax: 100_000,
      }),
    }).run(
      {
        id: "spin-agent",
        name: "Spin Agent",
        instructions: "Help the user.",
        model: provider.id,
        tools: ["spin"],
        sandbox: { mode: "none" },
      },
      {
        input: "Go on.",
        sessionId: "fresh-start-summary",
        history: [
          { role: "user", content: "Summary of the harbour survey.", metadata: metadata! },
          { role: "user", content: "Which pier is next?" },
          { role: "assistant", content: "Pier four." },
        ],
      },
    );
    expect(trace.events.filter((event) => event.kind === "context.fresh_start")).toHaveLength(1);
    return seen.at(-1)!;
  };
  const pin = { [ORGANIZED_COMPACTION_PINNED_METADATA_KEY]: true };

  it("keeps the summary of a compacted chat, before the user's turns", async () => {
    const { messages } = await lastRequest({ ...pin, omegaSyntheticTurn: "compact-summary" });
    const at = (text: string): number => messages.findIndex((message) => message.content === text);
    expect(at("Summary of the harbour survey.")).toBeGreaterThan(-1);
    expect(at("Which pier is next?")).toBeGreaterThan(at("Summary of the harbour survey."));
  });

  it("does not keep a progress summary of the run", async () => {
    const { messages } = await lastRequest(pin);
    expect(JSON.stringify(messages)).not.toContain("Summary of the harbour survey.");
  });
});
