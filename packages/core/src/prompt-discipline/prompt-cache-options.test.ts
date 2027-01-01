import { describe, expect, it } from "vitest";
import {
  ORGANIZED_COMPACTION_PINNED_METADATA_KEY,
  estimateContextTokens,
} from "../context-budget.js";
import { deriveStickyPromptCacheKey as adapterDeriveStickyPromptCacheKey } from "../openai-responses-adapter.js";
import type { Message } from "../types.js";
import {
  DEFAULT_CONTEXT_OVERFLOW_REFILL_FRACTION,
  FOLDED_CHAT_NOTICE,
  chatPromptCacheOptions,
  deriveStickyPromptCacheKey,
  foldedHistory,
  isContextWindowFullError,
  mayFoldAndAskAgain,
  tokensAllowed,
} from "./prompt-cache-options.js";

const UNSTATED = 'Model provider x failed: 400 {"error":{"code":"context_length_exceeded"}}';

const makeTurn = (n: number, size: number): Message[] => [
  { role: "user", content: `request ${n}` },
  { role: "assistant", content: "", toolCalls: [{ id: `c${n}`, name: "read", arguments: {} }] },
  { role: "tool", toolCallId: `c${n}`, content: "y".repeat(size) },
  { role: "assistant", content: `answer ${n}` },
];

const makeChat = (turns: number, size: number): Message[] =>
  Array.from({ length: turns }, (_, n) => makeTurn(n, size)).flat();

describe("prompt-discipline prompt-cache-options", () => {
  it("matches openai-responses-adapter deriveStickyPromptCacheKey for all shapes", () => {
    const samples = [
      "resume-session-42",
      "  spaces and / slashes!!  ",
      "omega-sess-already-prefixed",
      "",
      "---",
      "x".repeat(120),
    ];
    for (const sample of samples) {
      expect(deriveStickyPromptCacheKey(sample)).toBe(adapterDeriveStickyPromptCacheKey(sample));
    }
  });

  it("builds default and overridden sticky prompt-cache options safely", () => {
    expect(chatPromptCacheOptions("session-42")).toEqual({
      promptCacheKey: "omega-sess-session-42",
      contextOverflowRefillFraction: DEFAULT_CONTEXT_OVERFLOW_REFILL_FRACTION,
      cacheSafeOverflowTrim: true,
    });
    expect(
      chatPromptCacheOptions("session-42", {
        contextOverflowRefillFraction: undefined,
        cacheSafeOverflowTrim: false,
      }),
    ).toEqual({
      promptCacheKey: "omega-sess-session-42",
    });
    expect(
      chatPromptCacheOptions("session-42", {
        contextOverflowRefillFraction: 0.7,
        cacheSafeOverflowTrim: true,
      }),
    ).toEqual({
      promptCacheKey: "omega-sess-session-42",
      contextOverflowRefillFraction: 0.7,
      cacheSafeOverflowTrim: true,
    });
    expect(FOLDED_CHAT_NOTICE).toContain("/compact");
  });

  it("classifies context-window-full errors and extracts allowed token counts", () => {
    expect(isContextWindowFullError(UNSTATED)).toBe(true);
    expect(
      isContextWindowFullError(
        "Model request to openai/gpt-6 is too large: 90000 against a 64,000-token window",
      ),
    ).toBe(true);
    expect(
      isContextWindowFullError(
        "Model provider x failed: 429 rate limit: maximum context length is 8000",
      ),
    ).toBe(false);
    expect(isContextWindowFullError("Model provider x failed: 500")).toBe(false);

    expect(tokensAllowed("maximum context length is 128,000 tokens")).toBe(128_000);
    expect(tokensAllowed("against a 32,768-token window")).toBe(32_768);
    expect(tokensAllowed("exceeds tokens allowed (200000)")).toBe(200_000);
    expect(tokensAllowed("n_ctx=8192 exceeded")).toBe(8_192);
    expect(tokensAllowed("maximum context length is 500")).toBeUndefined();
    expect(tokensAllowed(UNSTATED)).toBeUndefined();
  });

  it("folds long transcripts while preserving standing messages, tool pairing, and grapheme integrity", () => {
    const history: Message[] = [
      { role: "system", content: "rules" },
      {
        role: "user",
        content: "pinned summary",
        metadata: { [ORGANIZED_COMPACTION_PINNED_METADATA_KEY]: true },
      },
      ...makeChat(30, 4_000),
    ];
    const folded = foldedHistory(history, "This model's maximum context length is 8000 tokens.");
    expect(folded).toBeDefined();
    if (folded === undefined) throw new Error("expected folded history");
    expect(estimateContextTokens(folded)).toBeLessThanOrEqual(4_000);
    expect(folded[0]).toBe(history[0]);
    expect(folded[1]).toBe(history[1]);
    expect(folded.at(-1)).toBe(history.at(-1));
    const callIds = folded.flatMap((m) => m.toolCalls ?? []).map((c) => c.id);
    expect(folded.filter((m) => m.role === "tool").map((m) => m.toolCallId)).toEqual(callIds);

    // Grapheme safety when truncating a single oversized message full of emoji.
    const emojiHistory: Message[] = [
      { role: "user", content: "😀".repeat(100_000) },
      { role: "assistant", content: "done" },
    ];
    const foldedEmoji = foldedHistory(emojiHistory, UNSTATED);
    expect(foldedEmoji).toBeDefined();
    const text = String(foldedEmoji?.[0]?.content ?? "");
    expect(text).toContain("…\n[The rest of this message was left out");
    expect(text.includes("\uFFFD")).toBe(false);
    expect(text.isWellFormed()).toBe(true);

    expect(foldedHistory([], UNSTATED)).toBeUndefined();
    expect(foldedHistory([{ role: "user", content: "hi" }], UNSTATED)).toBeUndefined();
  });

  it("gates mayFoldAndAskAgain and resists Object.prototype pollution", () => {
    const base = { message: UNSTATED, folded: false, begun: false, stopped: false };
    expect(mayFoldAndAskAgain(base)).toBe(true);
    expect(mayFoldAndAskAgain({ ...base, folded: true })).toBe(false);
    expect(mayFoldAndAskAgain({ ...base, begun: true })).toBe(false);
    expect(mayFoldAndAskAgain({ ...base, stopped: true })).toBe(false);

    const proto = Object.prototype as Record<string, unknown>;
    proto.contextOverflowRefillFraction = 0.99;
    proto.cacheSafeOverflowTrim = false;
    proto.folded = true;
    try {
      expect(chatPromptCacheOptions("s1", {})).toEqual({
        promptCacheKey: "omega-sess-s1",
        contextOverflowRefillFraction: DEFAULT_CONTEXT_OVERFLOW_REFILL_FRACTION,
        cacheSafeOverflowTrim: true,
      });
      expect(
        mayFoldAndAskAgain({ message: UNSTATED, begun: false, stopped: false } as unknown as {
          message: string;
          folded: boolean;
          begun: boolean;
          stopped: boolean;
        }),
      ).toBe(true);
    } finally {
      delete proto.contextOverflowRefillFraction;
      delete proto.cacheSafeOverflowTrim;
      delete proto.folded;
    }
  });
});
