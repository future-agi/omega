import { describe, expect, it } from "vitest";
import { createAnswerPartReader } from "./answer-part.js";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const data = (frame: object): string => `data: ${JSON.stringify(frame)}\n\n`;
const chat = (delta: object, more: object = {}): string =>
  data({ choices: [{ index: 0, delta, finish_reason: null }], ...more });
const item = (given: object): string =>
  data({ type: "response.output_item.added", output_index: 0, item: given });
const block = (given: object): string =>
  data({ type: "content_block_start", index: 0, content_block: given });

function hasPart(stream: string, size = stream.length): boolean {
  const reader = createAnswerPartReader();
  const all = bytes(stream);
  for (let at = 0; at < all.length; at += size) reader.read(all.subarray(at, at + size));
  return reader.hasPart();
}

describe("whether a part of an answer came", () => {
  it.each([
    ["no byte", ""],
    ["a comment", ": keep-alive\n\n: one that is not whole"],
    ["the role", chat({ role: "assistant", content: "", refusal: null, tool_calls: [] })],
    ["the role and a count", chat({ role: "assistant" }, { usage: { prompt_tokens: 5 } })],
    ["the start of a response", `event: response.created\n${data({ type: "response.created" })}`],
    ["an empty thought", item({ type: "reasoning", id: "rs", summary: [] })],
    ["an empty message", item({ type: "message", id: "m", role: "assistant", content: [] })],
    ["the start of a message", data({ type: "message_start", message: { content: [] } })],
    ["an empty text block", block({ type: "text", text: "" })],
    ["an empty thinking block", block({ type: "thinking", thinking: "", signature: "" })],
  ])("%s: no", (_name, stream) => {
    expect(hasPart(stream)).toBe(false);
  });

  it.each([
    ["text", chat({ content: "é" })],
    ["a thought", chat({ reasoning_content: "a" })],
    ["a thought by another name", chat({ role: "assistant", content: "", reasoning: "a" })],
    ["a tool call", chat({ tool_calls: [{ index: 0, function: { name: "read_file" } }] })],
    ["the end", data({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })],
    ["a function call", item({ type: "function_call", name: "read_file", arguments: "" })],
    ["a hidden thought", item({ type: "reasoning", encrypted_content: "a" })],
    ["a tool block", block({ type: "tool_use", id: "t", name: "read_file", input: {} })],
    ["a frame nobody knows", data({ type: "something.new" })],
    ["a line that is no JSON", "data: hello\n\n"],
    ["a line that is not whole", 'data: {"choices"'],
  ])("%s: yes, in one piece or byte by byte", (_name, stream) => {
    expect(hasPart(stream)).toBe(true);
    expect(hasPart(chat({ role: "assistant", content: "" }) + stream, 1)).toBe(true);
  });

  it("the role, byte by byte: no", () => {
    expect(hasPart(chat({ role: "assistant", content: "" }), 1)).toBe(false);
  });
});
