import type { Message, ToolResult } from "@omega/core";
import { describe, expect, it } from "vitest";
import { createCommittedToolTrace } from "./committed-tool-trace.js";

const shorten = (message: Message): Message => ({
  ...message,
  content: String(message.content).slice(0, 20),
});

/** The way it was done before: the whole turn, after every step. */
function wholeTurn(messages: readonly Message[], results: readonly ToolResult[]): Message[] {
  const ids = new Set(results.map((result) => result.id));
  const selected: Message[] = [];
  for (const message of messages) {
    if (message.role === "assistant" && message.toolCalls !== undefined) {
      const toolCalls = message.toolCalls.filter((call) => ids.has(call.id));
      if (toolCalls.length > 0) selected.push(shorten({ ...message, toolCalls }));
    } else if (
      message.role === "tool" &&
      message.toolCallId !== undefined &&
      ids.has(message.toolCallId)
    ) {
      selected.push(shorten(message));
    }
  }
  return selected;
}

const call = (id: string): Message =>
  ({
    role: "assistant",
    content: `calls ${id}`,
    toolCalls: [{ id, name: "file_read", arguments: {} }],
  }) as Message;
const answer = (id: string): Message =>
  ({
    role: "tool",
    name: "file_read",
    toolCallId: id,
    content: `result of ${id} ${"x".repeat(40)}`,
  }) as Message;
const result = (id: string): ToolResult =>
  ({ id, name: "file_read", ok: true, content: "" }) as ToolResult;

/** The same numbers every time. */
function dice(seed: number): (sides: number) => number {
  let state = seed;
  return (sides) => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return Math.floor((state / 2_147_483_648) * sides);
  };
}

describe("the finished calls of a turn", () => {
  it("are the same as when the whole turn is read after every step, in 500 made-up courses", () => {
    for (let course = 1; course <= 500; course += 1) {
      const roll = dice(course);
      const trace = createCommittedToolTrace(shorten);
      let messages: Message[] = [{ role: "user", content: "do it" }];
      const results: ToolResult[] = [];
      let kept: readonly Message[] = [];
      for (let step = 0; step < 12; step += 1) {
        const ids = Array.from({ length: 1 + roll(3) }, (_, i) => `c${step}-${i}`);
        messages = [
          ...messages,
          {
            role: "assistant",
            content: `step ${step}`,
            toolCalls: ids.map((id) => ({ id, name: "file_read", arguments: {} })),
          } as Message,
          ...ids.map(answer),
        ];
        // Sometimes a result is told a step later, or never.
        for (const id of ids) if (roll(8) > 0) results.push(result(id));
        if (roll(6) === 0 && step > 0) results.push(result(`c${step - 1}-0`));
        // Sometimes the chat was shortened, or an old result was taken out of it.
        if (roll(6) === 0) messages = messages.slice(roll(messages.length));
        if (roll(6) === 0)
          messages = messages.map((message, i) =>
            i === roll(messages.length) ? { ...message, content: "taken out" } : message,
          );
        const whole = wholeTurn(messages, results);
        if (whole.length > 0) kept = whole;
        trace.update(messages, results);
        if (whole.length > 0)
          expect(trace.messages, `course ${course}, step ${step}`).toEqual(kept);
      }
    }
  });

  it("a new turn begins empty", () => {
    const trace = createCommittedToolTrace(shorten);
    trace.update([call("a"), answer("a")], [result("a")]);
    expect(trace.messages).toHaveLength(2);
    trace.clear();
    expect(trace.messages).toEqual([]);
    trace.update([call("b"), answer("b")], [result("b")]);
    expect(trace.messages).toEqual([call("b"), answer("b")].map(shorten));
  });

  it("after 100,000 steps the next one reads only itself", () => {
    let shortened = 0;
    const trace = createCommittedToolTrace((message) => {
      shortened += 1;
      return shorten(message);
    });
    const messages: Message[] = [];
    const results: ToolResult[] = [];
    const step = (n: number): void => {
      messages.push(call(`c${n}`), answer(`c${n}`));
      results.push(result(`c${n}`));
    };
    for (let n = 0; n < 100_000; n += 1) step(n);
    trace.update(messages, results);
    expect(trace.messages).toHaveLength(200_000);
    shortened = 0;
    step(100_000);
    trace.update([...messages], results);
    expect(shortened).toBe(2);
    expect(trace.messages).toHaveLength(200_002);
  });
});
