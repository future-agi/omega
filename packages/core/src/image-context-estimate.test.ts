import { describe, expect, it } from "vitest";
import { ANTHROPIC_IMAGE_TOKEN_CEILING } from "./anthropic-media-token-bound.js";
import {
  estimateContextTokens,
  estimateMessageTokens,
  planContextCompaction,
} from "./context-budget.js";
import { ContextOverflowGuard } from "./context-overflow-guard.js";
import {
  CONTEXT_IMAGE_TOKEN_CEILING,
  CONTEXT_IMAGE_TOKEN_FALLBACK,
  contextImageTokenEstimate,
  RESPONSES_IMAGE_TOKEN_CEILING,
  responsesImageTokenUpperBound,
} from "./image-token-bound.js";
import { StepwiseToolResultPruner } from "./omega-apex-organs.js";
import type { ContentPart, Message } from "./types.js";

/** The header of a PNG of this size, which is all the estimate reads. */
function png(width: number, height: number): string {
  const bytes = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  bytes.writeUInt32BE(13, 8);
  bytes.write("IHDR", 12, "latin1");
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes.toString("base64");
}

const SCREENSHOT = png(1280, 800);
const imagePart = (source: { readonly data?: string; readonly url?: string }): ContentPart => ({
  type: "image",
  mimeType: "image/png",
  ...source,
});
/** The tokens a message's image adds to the estimate of the same message without it. */
const imageTokens = (part: ContentPart, role: Message["role"] = "user"): number =>
  estimateMessageTokens({ role, content: [part] }) - estimateMessageTokens({ role, content: [] });

/** A tool loop: `texts` tool results of `chars` characters each, then `screenshots` results that hold one screenshot. */
function toolLoop(texts: number, chars: number, screenshots: number): Message[] {
  const turn = (id: string, content: Message["content"]): Message[] => [
    { role: "assistant", content: "", toolCalls: [{ id, name: "look", arguments: {} }] },
    { role: "tool", name: "look", toolCallId: id, content },
  ];
  return [
    { role: "user", content: "Check every page." },
    ...Array.from({ length: texts }, (_, i) => turn(`text-${i}`, "x".repeat(chars))).flat(),
    ...Array.from({ length: screenshots }, (_, i) =>
      turn(`shot-${i}`, [{ type: "text", text: "{}" }, imagePart({ data: SCREENSHOT })]),
    ).flat(),
  ];
}

describe("the size of an image in a context window", () => {
  // Claude's published token cost by image size (high-resolution tier).
  it.each([
    [1000, 1000, 1_296],
    [1092, 1092, 1_521],
    [1280, 800, 1_334],
    [1920, 1080, 2_691],
    [2000, 1500, 3_888],
    [3840, 2160, 4_784],
  ])("is within 5% of the published cost of a %ix%i image", (width, height, published) => {
    const estimate = contextImageTokenEstimate({ width, height });
    expect(Math.abs(estimate / published - 1)).toBeLessThan(0.05);
  });

  it("is one token per 750 pixels, capped, with a fallback for an unknown size", () => {
    expect(contextImageTokenEstimate({ width: 1280, height: 800 })).toBe(1_366);
    expect(contextImageTokenEstimate({ width: 1, height: 1 })).toBe(1);
    expect(contextImageTokenEstimate({ width: 8000, height: 8000 })).toBe(
      CONTEXT_IMAGE_TOKEN_CEILING,
    );
    expect(CONTEXT_IMAGE_TOKEN_CEILING).toBe(ANTHROPIC_IMAGE_TOKEN_CEILING);
    expect(contextImageTokenEstimate(undefined)).toBe(CONTEXT_IMAGE_TOKEN_FALLBACK);
    expect(CONTEXT_IMAGE_TOKEN_FALLBACK).toBe(1_600);
  });

  it("leaves the worst-case bound of the spend guards as it was", () => {
    expect(responsesImageTokenUpperBound({ width: 1280, height: 800 })).toBe(36_835);
    expect(responsesImageTokenUpperBound({ width: 1, height: 1 })).toBe(8_500);
    expect(responsesImageTokenUpperBound(undefined)).toBe(RESPONSES_IMAGE_TOKEN_CEILING);
    expect(RESPONSES_IMAGE_TOKEN_CEILING).toBe(73_800);
  });

  it("is what a message's image adds to the context estimate, wherever the image comes from", () => {
    // context-budget uses imageContextTokens (model patch rules, 1,334 for 1280x800, 4,784 fallback).
    expect(imageTokens(imagePart({ data: SCREENSHOT }))).toBe(1_334);
    expect(imageTokens(imagePart({ data: SCREENSHOT }), "tool")).toBe(1_334);
    expect(imageTokens(imagePart({ url: `data:image/png;base64,${SCREENSHOT}` }))).toBe(1_334);
    expect(imageTokens(imagePart({ url: "https://example.test/page.png" }))).toBe(4_784);
    expect(imageTokens(imagePart({ data: "bm90IGFuIGltYWdl" }))).toBe(4_784);
  });
});

describe("trimming a history that holds screenshots", () => {
  it("keeps tool results while text and screenshots together are far below the threshold", () => {
    // About 24,000 tokens of text and 5,500 of images. At the spend bound the 4 images alone were 147,340.
    const messages = toolLoop(12, 8_000, 4);
    expect(estimateContextTokens(messages)).toBeLessThan(35_000);
    const pruned = new StepwiseToolResultPruner({ atTokens: 120_000 }).prune(messages);
    expect(pruned.stepped).toBe(false);
    expect(pruned.messages).toEqual(messages);
  });

  it("sends a request with 16 screenshots as built on a 200,000-token window", () => {
    const messages = toolLoop(2, 4_000, 16);
    const fitted = new ContextOverflowGuard().fit({
      providerId: "fixture",
      limits: { contextTokens: { value: 200_000, source: "provider-docs" } } as never,
      messages,
      tools: [],
      run: { transcript: messages, start: 1 },
    });
    expect(fitted.trim).toBeUndefined();
    expect(fitted.messages).toEqual(messages);
  });

  it("still trims when the images really fill the window", () => {
    const messages = toolLoop(2, 4_000, 16);
    const fitted = new ContextOverflowGuard().fit({
      providerId: "fixture",
      limits: { contextTokens: { value: 24_000, source: "provider-docs" } } as never,
      messages,
      tools: [],
      run: { transcript: messages, start: 1 },
    });
    expect(fitted.trim).toMatchObject({ limitTokens: 24_000, fits: true });
    expect(fitted.messages).not.toEqual(messages);
  });

  it("does not plan a compaction for ten screenshots under a 50,000-token budget", () => {
    const plan = planContextCompaction(toolLoop(0, 0, 10), { maxTokens: 50_000 });
    expect(plan.overBudget).toBe(false);
    expect(plan.toSummarize).toEqual([]);
  });
});
