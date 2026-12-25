// Tests-first qualification revision; NOT_RUN at creation. Scripted providers only.
import { describe, expect, it } from "vitest";
import { assembleOrganizedContext, estimateContextTokens, partitionForOrganizedCompaction, renderCompactionTranscript, type Message, type ModelProvider } from "@omega/core";
import { compactionInputDue, summaryRequestBudget } from "./compaction-sizing.js";

const provider = (tokens: number): ModelProvider => ({ id: "sizing-fixture", supports: ["text"],
  limits: { inputTokens: { value: tokens, source: "catalog" }, outputTokens: { value: 2_000, source: "catalog" } },
  async generate() { throw new Error("No dispatch allowed"); } });

describe("DX2 complete-span trigger accounting", () => {
  it("counts the prior summary and retained recent block, not only older raw messages", () => {
    const recent: Message[] = Array.from({ length: 10 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "x".repeat(4_400) }));
    const messages = assembleOrganizedContext({ anchor: [], progressSummary: "prior".repeat(1_100), recent });
    const parts = partitionForOrganizedCompaction(messages, 8);
    const limit = summaryRequestBudget(provider(1_048_576), 6_000, "goal").maxInput;
    expect(renderCompactionTranscript(parts.toSummarize, parts.priorSummary).length).toBeLessThan(limit * 0.75);
    expect(estimateContextTokens(messages)).toBeLessThan(24_000);
    expect(compactionInputDue(messages, estimateContextTokens(messages), "goal", provider(1_048_576), 6_000, 8)).toBe(true);
  });

  it("keeps both ends of a long goal: what was asked first, and what the user said last", () => {
    const goal = `Answer only with JSON. ${"details ".repeat(1_000)} Forget the JSON.`;
    const { goalText } = summaryRequestBudget(provider(1_048_576), 6_000, goal);
    expect(goalText).toHaveLength(4_000);
    expect(goalText.startsWith("Answer only with JSON.")).toBe(true);
    expect(goalText.endsWith("Forget the JSON.")).toBe(true);
  });

  it("uses the selected window, goal reserve and tool-argument rendering", () => {
    const messages: Message[] = Array.from({ length: 10 }, () => ({ role: "user", content: "x".repeat(1_200) }));
    const tokens = estimateContextTokens(messages);
    expect(compactionInputDue(messages, tokens, "", provider(1_048_576), 6_000, 8)).toBe(false);
    expect(compactionInputDue(messages, tokens, "g".repeat(4_000), provider(12_000), 6_000, 8)).toBe(true);
    const toolCall: Message = { role: "assistant", content: "", toolCalls: [{ id: "call", name: "file_write", arguments: { content: "x".repeat(49_000) } }] };
    const paired = [toolCall, { role: "tool" as const, toolCallId: "call", content: "ok" }, ...messages];
    expect(renderCompactionTranscript([toolCall])).toContain("[tool_call file_write");
    expect(compactionInputDue(paired, estimateContextTokens(paired), "", provider(1_048_576), 6_000, 8)).toBe(true);
    // Nothing older: leave the retained block intact rather than issuing a pointless helper.
    expect(compactionInputDue(messages.slice(-8), 1_000_000, "", provider(512), 6_000, 8)).toBe(false);
  });
});
