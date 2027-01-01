import type { Message, ModelProvider, TranscriptSummarizer } from "@omega/core";
import { describe, expect, it } from "vitest";
import { buildOrgans } from "./organs.js";
import { fullProfile } from "./profiles.js";

// Two rules decide when the harness compacts: a share of the whole window, lower when a summarizer is set, and a share of
// the room that is left beside the reply. The earlier one wins, and close to the end the second needs no summarizer.
const step = (
  id: string,
  name: string,
  args: Record<string, string>,
  result: object,
): Message[] => [
  { role: "assistant", content: "", toolCalls: [{ id, name, arguments: args }] },
  { role: "tool", name, toolCallId: id, content: JSON.stringify(result) },
];
const messages: Message[] = [
  { role: "system", content: "You are helpful." },
  { role: "user", content: "Fix the parser." },
  ...step("1", "edit_file", { path: "src/a.ts" }, { ok: true }),
  ...Array.from({ length: 12 }, (_, at) =>
    step(`r${at}`, "shell", { command: `cat ${at}` }, { exitCode: 0 }),
  ).flat(),
  { role: "assistant", content: "Read it." },
  { role: "user", content: "Go on." },
];

async function review(input: {
  readonly window: number;
  readonly reply: number;
  readonly used: number;
  readonly summarizer?: TranscriptSummarizer;
}) {
  const provider = {
    id: "limits-model",
    supports: ["text"],
    limits: {
      inputTokens: { value: input.window, source: "catalog" },
      outputTokens: { value: input.reply, source: "catalog" },
    },
    generate: async () => {
      throw new Error("a review asks no model here");
    },
  } as unknown as ModelProvider;
  const manager = buildOrgans({
    organs: { ...fullProfile().organs, contextManager: { metacognition: false } },
    provider,
    env: {},
    ...(input.summarizer === undefined ? {} : { transcriptSummarizer: input.summarizer }),
  }).contextManager!;
  const result = await manager.reviewTurn({
    turn: 9,
    anchor: { systemPrompt: "You are helpful.", goal: "Fix the parser.", constraints: [] },
    messages,
    estTokens: Math.round(input.window * input.used),
    rotSignals: [],
    repeatCount: 0,
    turnsSinceCoreProgress: 0,
    sandboxId: "s",
  });
  return result.compactedMessages === undefined
    ? undefined
    : JSON.stringify(result.compactedMessages);
}

const summarizer: TranscriptSummarizer = async () => "SUMMARY OF THE MODEL";
const broken: TranscriptSummarizer = async () => {
  throw new Error("no route");
};

describe("when the harness compacts", () => {
  it("summarizes at 55% of the window when the reply leaves more room than that", async () => {
    const small = { window: 100_000, reply: 10_000, summarizer };
    expect(await review({ ...small, used: 0.5 })).toBeUndefined();
    expect(await review({ ...small, used: 0.57 })).toContain("SUMMARY OF THE MODEL");
  });

  it("summarizes earlier when a long reply leaves less room, also in a large window", async () => {
    const large = { window: 1_000_000, summarizer, used: 0.65 };
    expect(await review({ ...large, reply: 128_000 })).toContain("SUMMARY OF THE MODEL");
    expect(await review({ ...large, reply: 8_000 })).toBeUndefined();
  });

  it("keeps a record of the work near the end when the summarizer fails or none is set", async () => {
    const small = { window: 100_000, reply: 10_000 };
    for (const own of [{ summarizer: broken }, {}]) {
      expect(await review({ ...small, ...own, used: 0.57 })).toBeUndefined();
      const kept = await review({ ...small, ...own, used: 0.8 });
      expect(kept).toContain("Fix the parser.");
      expect(kept).toContain("src/a.ts");
    }
  });
});
