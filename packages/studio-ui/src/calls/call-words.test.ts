// A node's calls in words (pure).
import { describe, expect, it } from "vitest";
import type { StudioModelCall, StudioNodeToolCall } from "@omega/studio-protocol/client";
import { approvalWords, costHint, costWords, durationWords, modelSummary, spanTookWords, tokenWords, toolSummary, TOOL_STATUS_WORDS } from "./call-words.js";

const model = (over: Partial<StudioModelCall> = {}): StudioModelCall => ({
  callId: "model_run_1_0", model: "m", turn: 0, startedAt: null, durationMs: null, usage: null, costUsd: null, toolCalls: [], content: null, ...over
});
const tool = (over: Partial<StudioNodeToolCall> = {}): StudioNodeToolCall => ({
  callId: "c1", toolName: "t", source: "node", tag: null, status: "succeeded", startedAt: null, durationMs: 4, progress: [], error: null,
  arguments: null, ...over
});

describe("call words", () => {
  it("say who let a call that asked first run, in words and never an id; a collapsed call says it first", () => {
    const tests = { reviewerId: "studio-tests", reason: "In tests, every tool call that asks first is approved." };
    expect(approvalWords(tests)).toBe("Approved by the tests");
    expect(approvalWords({ reviewerId: "local", reason: null })).toBe("Approved by you");
    expect(approvalWords({ reviewerId: "ana", reason: null })).toBe("Approved by ana");
    expect(toolSummary(tool({ approval: tests }))).toBe("Approved by the tests");
    expect(toolSummary(tool({ approval: tests, error: "The CRM is down.\nmore" }))).toBe("Approved by the tests · The CRM is down.");
    expect(toolSummary(tool({ approval: { reviewerId: "local", reason: null }, progress: [{ done: 1 }] }))).toBe("Approved by you · 1 update · last: {\"done\":1}");
    expect(toolSummary(tool())).toBe("");
  });

  it("say tokens a model reported, including thinking, or that it reported none; an unpriced call's cost is $—", () => {
    expect(tokenWords({ inputTokens: 32, outputTokens: 9, reasoningTokens: 12, totalTokens: 53 })).toBe("32 in · 9 out · 12 thinking tokens");
    expect(tokenWords({ inputTokens: 32, outputTokens: 9, totalTokens: 41 })).toBe("32 in · 9 out tokens");
    expect(tokenWords({ inputTokens: null, outputTokens: null, totalTokens: 12 })).toBe("12 tokens");
    expect(tokenWords(null)).toBe("Tokens unavailable");
    expect(costWords(null)).toBe("$—");
    expect(costWords(0.000231)).toBe("$0.0002");
    expect(durationWords(null)).toBe("time unknown");
    expect(durationWords(812)).toBe("812 ms");
    expect(durationWords(1_250)).toBe("1.3 s");
  });

  it("say why a call has no cost, by the rule the server prices with", () => {
    const counted = { inputTokens: 32, outputTokens: 9, totalTokens: 41 };
    expect(costHint(model({ model: "m", usage: counted, costUsd: 0.0001 }))).toBeUndefined();
    expect(costHint(model({ model: "m", usage: counted }))).toBe("No price set for m");
    expect(costHint(model({ model: "m", usage: null }))).toBe("m reported too few token counts to price this call");
    expect(costHint(model({ model: "m", usage: { inputTokens: null, outputTokens: null, totalTokens: 12 } })))
      .toBe("m reported too few token counts to price this call");
  });

  it("say how a trace span stands in the header's words, and why one with no end has no duration", () => {
    const span = { startedAt: "2026-10-13T12:00:00.000Z" };
    expect(spanTookWords({ ...span, status: "succeeded", endedAt: "2026-10-13T12:00:01.250Z" })).toBe("1.3 s");
    expect(spanTookWords({ ...span, status: "running", endedAt: null })).toBe("still open");
    expect(spanTookWords({ ...span, status: "waiting", endedAt: null })).toBe("still open");
    expect(spanTookWords({ ...span, status: "interrupted", endedAt: null })).toBe("no end recorded");
    expect(spanTookWords({ ...span, status: "succeeded", endedAt: null })).toBe("no end recorded");
    expect([TOOL_STATUS_WORDS.interrupted, TOOL_STATUS_WORDS.cancelled, TOOL_STATUS_WORDS.paused, TOOL_STATUS_WORDS.waited])
      .toEqual(["Interrupted", "Stopped", "Paused", "Waited for you"]);
  });

  it("sum a call up in one line: what the model asked for or said, a tool's error or latest progress", () => {
    expect(modelSummary(model({ toolCalls: [{ id: "c", name: "write_file" }] }))).toBe("Asked for write_file");
    expect(modelSummary(model({ content: { promptSource: "transcript", prompt: [], response: "Done.\nMore" } }))).toBe("Done.");
    expect(modelSummary(model())).toBe("Replied");
    expect(toolSummary(tool({ progress: [{ page: 1 }, { page: 2 }] }))).toBe('2 updates · last: {"page":2}');
    expect(toolSummary(tool({ status: "failed", error: "The CRM is unreachable." }))).toBe("The CRM is unreachable.");
    expect(toolSummary(tool())).toBe("");
  });
});
