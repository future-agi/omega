import { describe, expect, it } from "vitest";
import { isPartOfAnswer, partLength } from "./answer-part.js";

const chat = (delta: object, more: object = {}): object => ({
  choices: [{ index: 0, delta, finish_reason: null }],
  ...more,
});
const item = (given: object): object => ({
  type: "response.output_item.added",
  output_index: 0,
  item: given,
});
const block = (given: object): object => ({
  type: "content_block_start",
  index: 0,
  content_block: given,
});

describe("whether a part of an answer came", () => {
  it.each([
    ["the role", chat({ role: "assistant", content: "", refusal: null, tool_calls: [] })],
    ["the role and a count", chat({ role: "assistant" }, { usage: { prompt_tokens: 5 } })],
    ["the start of a response", { type: "response.created" }],
    ["an empty thought", item({ type: "reasoning", id: "rs", summary: [] })],
    ["an empty message", item({ type: "message", id: "m", role: "assistant", content: [] })],
    ["the start of a message", { type: "message_start", message: { content: [] } }],
    ["an empty text block", block({ type: "text", text: "" })],
    ["an empty thinking block", block({ type: "thinking", thinking: "", signature: "" })],
  ])("%s: no", (_name, frame) => {
    expect(isPartOfAnswer(frame)).toBe(false);
    expect(partLength(frame)).toBe(0);
  });

  it.each([
    ["text", chat({ content: "é" })],
    ["a thought", chat({ reasoning_content: "a" })],
    ["a thought by another name", chat({ role: "assistant", content: "", reasoning: "a" })],
    ["a tool call", chat({ tool_calls: [{ index: 0, function: { name: "read_file" } }] })],
    ["the end", { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }],
    ["a function call", item({ type: "function_call", name: "read_file", arguments: "" })],
    ["a hidden thought", item({ type: "reasoning", encrypted_content: "a" })],
    ["a tool block", block({ type: "tool_use", id: "t", name: "read_file", input: {} })],
    ["a frame nobody knows", { type: "something.new" }],
  ])("%s: yes", (_name, frame) => {
    expect(isPartOfAnswer(frame)).toBe(true);
  });
});

describe("how long a part of an answer is", () => {
  const args = '{"path":"a"}';
  it.each([
    ["text", chat({ content: "12345" }), 5],
    ["a thought, sent under two names", chat({ reasoning_content: "123", reasoning: "123" }), 3],
    ["a thought by another name", chat({ reasoning: "123" }), 3],
    ["a call", chat({ tool_calls: [{ function: { name: "read", arguments: args } }] }), 16],
    ["text of a response", { type: "response.output_text.delta", delta: "12345" }, 5],
    ["the call of a response", item({ type: "function_call", name: "read" }), 4],
    ["its arguments", { type: "response.function_call_arguments.delta", delta: args }, 12],
    ["a text block", { type: "content_block_delta", delta: { text: "12345" } }, 5],
    ["a thinking block", { type: "content_block_delta", delta: { thinking: "123" } }, 3],
    ["a tool block", { type: "content_block_delta", delta: { partial_json: args } }, 12],
    ["a frame nobody knows", { type: "something.new" }, 0],
  ])("%s", (_name, frame, length) => {
    expect(partLength(frame)).toBe(length);
  });
});
