import { describe, expect, it } from "vitest";
import { createSavedTextMemo, stringifyForSaving } from "./saved-text-masking.js";

describe("stringifyForSaving: names and ids", () => {
  const word = "assistant";
  const random = "Fixture7Value9Without3Prefix5Here";
  const masked = (value: unknown, memo?: ReturnType<typeof createSavedTextMemo>): unknown =>
    JSON.parse(stringifyForSaving(value, [word, random], undefined, memo));

  it("keeps a role, a type, an id and a tool name that equal a saved word, and hides the word in every text", () => {
    const record = {
      id: "assistant-1",
      agent: { tools: ["assistant"] },
      input: { input: "ask the assistant", sessionId: "assistant" },
      metadata: {
        transcript: [
          {
            role: "assistant",
            type: "assistant",
            toolName: "assistant",
            content: "I am an assistant",
            error: "no assistant",
          },
        ],
      },
    };
    for (const memo of [undefined, createSavedTextMemo()]) {
      expect(masked(record, memo)).toEqual({
        ...record,
        input: { input: "ask the [redacted]", sessionId: "assistant" },
        metadata: {
          transcript: [
            {
              role: "assistant",
              type: "assistant",
              toolName: "assistant",
              content: "I am an [redacted]",
              error: "no [redacted]",
            },
          ],
        },
      });
    }
  });

  it("hides the word in a tool's input and output, whatever the field is called", () => {
    const call = {
      name: "assistant",
      input: { name: "assistant", ids: ["assistant"], deep: { type: "assistant" } },
      output: { id: "assistant" },
    };
    expect(masked({ calls: [call] })).toEqual({
      calls: [
        {
          name: "assistant",
          input: { name: "[redacted]", ids: ["[redacted]"], deep: { type: "[redacted]" } },
          output: { id: "[redacted]" },
        },
      ],
    });
  });

  it("hides a value that is no word in a name or an id too", () => {
    expect(masked({ calls: [{ id: `call_${random}`, name: random, tools: [random] }] })).toEqual({
      calls: [{ id: "call_[redacted]", name: "[redacted]", tools: ["[redacted]"] }],
    });
  });
});

describe("stringifyForSaving: private keys and hidden characters", () => {
  const body = ["MIIfixture", "0123456789abcdef", "ghijklmnopqrstuv"].join("");
  const pem = `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----`;
  const known = "Fixture7Value9Without3Prefix5Here";

  it("removes the body of a private key where it is repeated, also when the key itself is a known value", () => {
    for (const values of [[], [pem]]) {
      const text = stringifyForSaving(
        { note: pem, log: `saw ${body.slice(4, 30)} there`, count: 3 },
        values,
        2,
      );
      for (let at = 0; at + 8 <= 26; at += 1)
        expect(text).not.toContain(body.slice(4 + at, 12 + at));
      expect(JSON.parse(text)).toMatchObject({ count: 3 });
    }
  });

  it("hides a known value with a hidden character inside, with and without a private key beside it", () => {
    const split = `${known.slice(0, 9)}\u200b${known.slice(9)}`;
    expect(JSON.parse(stringifyForSaving({ content: `a ${split} b` }, [known]))).toEqual({
      content: "a [redacted] b",
    });
    const both = JSON.parse(
      stringifyForSaving({ content: `a ${split} b`, note: pem }, [known]),
    ) as { content: string; note: string };
    expect(both.content).toBe("a [redacted] b");
    expect(both.note).not.toContain(body.slice(0, 8));
  });

  it("writes a document again with a value that was learned since", () => {
    const memo = createSavedTextMemo();
    const document = { content: `uses ${known}` };
    expect(stringifyForSaving(document, [], undefined, memo)).toContain(known);
    expect(stringifyForSaving(document, [known], undefined, memo)).toBe(
      '{"content":"uses [redacted]"}',
    );
  });
});
