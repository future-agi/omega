import { estimateContextTokens, type Message } from "@omega/core";
import { describe, expect, it } from "vitest";
import { foldedHistory, mayFoldAndAskAgain } from "./prompt-cache-options.js";

const UNSTATED = 'Model provider x failed: 400 {"error":{"code":"context_length_exceeded"}}';
const turn = (n: number, size: number): Message[] => [
  { role: "user", content: `request ${n}` },
  { role: "assistant", content: "", toolCalls: [{ id: `c${n}`, name: "read", arguments: {} }] },
  { role: "tool", toolCallId: `c${n}`, content: "y".repeat(size) },
  { role: "assistant", content: `answer ${n}` },
];
const chat = (turns: number, size: number): Message[] =>
  Array.from({ length: turns }, (_, n) => turn(n, size)).flat();

describe("a chat that is longer than the model can read", () => {
  it("is sent with its newest turns whole and what the person asked for before", () => {
    const history = chat(40, 4_000);
    const folded = foldedHistory(history, UNSTATED)!;
    expect(estimateContextTokens(folded)).toBeLessThanOrEqual(estimateContextTokens(history) / 2);
    expect(folded.at(-1)).toBe(history.at(-1));
    expect(folded[0]).toMatchObject({
      role: "user",
      content: expect.stringContaining("- request 0\n"),
    });
    const calls = folded.flatMap((message) => message.toolCalls ?? []).map((call) => call.id);
    expect(
      folded.filter((message) => message.role === "tool").map((message) => message.toolCallId),
    ).toEqual(calls);
    expect(history).toHaveLength(160);
  });

  it("keeps to the number that the refusal names", () => {
    const refusal =
      "This model's maximum context length is 8000 tokens. However, your messages resulted in 45000 tokens.";
    expect(estimateContextTokens(foldedHistory(chat(40, 4_000), refusal)!)).toBeLessThanOrEqual(
      4_000,
    );
  });

  it("cuts one message that is too long by itself, and keeps instructions and an earlier summary", () => {
    const history: Message[] = [
      { role: "system", content: "rules" },
      { role: "user", content: "z".repeat(400_000) },
      { role: "assistant", content: "read it" },
    ];
    const folded = foldedHistory(history, UNSTATED)!;
    expect(folded[0]).toBe(history[0]);
    expect(folded[1]!.content).toMatch(/^z+…\n\[The rest of this message was left out/u);
    expect(folded[2]).toBe(history[2]);
  });

  it("gives nothing when the chat does not get shorter", () => {
    expect(foldedHistory([], UNSTATED)).toBeUndefined();
    expect(foldedHistory([{ role: "user", content: "hi" }], UNSTATED)).toBeUndefined();
  });

  it("is asked again once, only for its length, and never after a step or a stop", () => {
    const failed = { message: UNSTATED, folded: false, begun: false, stopped: false };
    expect(mayFoldAndAskAgain(failed)).toBe(true);
    expect(mayFoldAndAskAgain({ ...failed, folded: true })).toBe(false);
    expect(mayFoldAndAskAgain({ ...failed, begun: true })).toBe(false);
    expect(mayFoldAndAskAgain({ ...failed, stopped: true })).toBe(false);
    expect(
      mayFoldAndAskAgain({
        ...failed,
        message: "Model provider x failed: 429 rate limit: maximum context length is 8000",
      }),
    ).toBe(false);
    expect(mayFoldAndAskAgain({ ...failed, message: "Model provider x failed: 500" })).toBe(false);
  });
});
