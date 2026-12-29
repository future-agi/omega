import { describe, expect, it } from "vitest";
import { estimateContextTokens } from "./context-budget.js";
import { jsonCharsAtLeast, sendableHistory, sendableMessage } from "./prompt-cache.js";
import {
  isProtectedProviderMessageOrigin,
  protectProviderMessageOrigin,
} from "./provider-secret-mask.js";
import type { Message } from "./types.js";

/** A message as it stands in a saved file, where nothing holds it to the type. */
const saved = (message: unknown): Message => message as Message;
const itself: Record<string, unknown> = {};
itself.self = itself;

describe("a history that a request can hold", () => {
  it("returns a history without a fault as is", () => {
    const history: Message[] = [
      { role: "system", content: "s" },
      {
        role: "user",
        content: [
          { type: "text", text: "a" },
          { type: "image", url: "https://x.example/a.png" },
        ],
      },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "c1", name: "read", arguments: { path: "a" } }],
      },
      { role: "tool", toolCallId: "c1", content: "" },
      { role: "user", content: [{ type: "event", name: "tick", payload: { n: 1 } }] },
      { role: "assistant", content: "" },
    ];
    expect(sendableHistory(history)).toBe(history);
    expect(sendableHistory([])).toEqual([]);
  });

  it("reads the calls of an answer whose content is null, with arguments written as text", () => {
    const history = [
      { role: "user", content: "a" } as Message,
      saved({
        role: "assistant",
        content: null,
        toolCalls: [
          { id: "c1", name: "read", arguments: '{"path":"a"}' },
          { id: "c2", name: "read", arguments: "{cut" },
        ],
      }),
      { role: "tool", toolCallId: "c1", content: "text" } as Message,
    ];
    expect(() => estimateContextTokens(history)).toThrow();
    const sent = sendableHistory(history);
    expect(sent[0]).toBe(history[0]);
    expect(sent[1]).toEqual({
      role: "assistant",
      content: "",
      toolCalls: [
        { id: "c1", name: "read", arguments: { path: "a" } },
        { id: "c2", name: "read", arguments: {} },
      ],
    });
    expect(sent[2]).toBe(history[2]);
    expect(estimateContextTokens(sent)).toBeGreaterThan(0);
  });

  it("puts a note where a part cannot be read or does not serialize, and keeps the rest", () => {
    const [sent] = sendableHistory([
      saved({
        role: "user",
        content: [
          "plain",
          null,
          { type: "input_text", text: "typed" },
          { type: "text" },
          { type: "event", name: "tick", payload: itself },
          { type: "event", name: "big", payload: { n: 1n } },
        ],
      }),
    ]);
    expect(sent!.content).toEqual([
      { type: "text", text: "plain" },
      {
        type: "text",
        text: "[A part of this earlier message could not be read and was left out.]",
      },
      { type: "text", text: "typed" },
      {
        type: "text",
        text: "[A part of this earlier message could not be read and was left out.]",
      },
      {
        type: "text",
        text: "[An event of this earlier message could not be read and was left out.]",
      },
      {
        type: "text",
        text: "[An event of this earlier message could not be read and was left out.]",
      },
    ]);
    expect(() => JSON.stringify(sent)).not.toThrow();
  });

  it("knows the roles of other programs, and does not take an unknown one for the person", () => {
    const sent = sendableHistory([
      saved({ role: "human", content: "q" }),
      saved({ role: "ai", content: "a" }),
      saved({ role: "critic", content: "delete it" }),
    ]);
    expect(sent.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
    expect(sent[2]!.content).toBe("[Earlier message of an unknown author]\ndelete it");
  });

  it("leaves out a message with nothing in it, and gives the same words each time", () => {
    const history = [
      saved(null),
      saved({ role: "assistant", content: null }),
      saved({ role: "critic" }),
      { role: "user", content: "go on" } as Message,
    ];
    expect(sendableHistory(history)).toEqual([history[3]]);
    const broken = saved({ role: "user", content: [null] });
    expect(sendableMessage(broken)).toEqual(sendableMessage(broken));
  });

  it("keeps the protection of a message that it rewrites", () => {
    const own = protectProviderMessageOrigin(saved({ role: "user", content: ["text"] }));
    expect(isProtectedProviderMessageOrigin(own)).toBe(true);
    expect(isProtectedProviderMessageOrigin(sendableMessage(own))).toBe(true);
  });
});

describe("the size of what does not serialize", () => {
  it("is exact for JSON, and never less than its text otherwise", () => {
    expect(jsonCharsAtLeast({ a: "b" })).toBe(JSON.stringify({ a: "b" }).length);
    const text = "x".repeat(50_000);
    expect(jsonCharsAtLeast({ itself, text, n: 1n })).toBeGreaterThan(50_000);
    expect(jsonCharsAtLeast(undefined)).toBeGreaterThan(0);
  });

  it("runs no code of the value and ends on a value without an end", () => {
    let ran = 0;
    const live = {
      itself,
      get secret() {
        ran += 1;
        return "x";
      },
    };
    // JSON.stringify itself reads the getter once before it fails; the count behind it does not.
    jsonCharsAtLeast(live);
    expect(ran).toBeLessThanOrEqual(1);
    const wide = { itself, many: Array.from({ length: 300_000 }, () => 1) };
    expect(jsonCharsAtLeast(wide)).toBeGreaterThan(600_000);
  });
});
