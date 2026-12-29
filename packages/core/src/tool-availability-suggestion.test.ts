import { expect, it } from "vitest";
import { priorToolCallNames } from "./tool-availability.js";
import type { Message } from "./types.js";

const asked = (name: string, error: string): Message[] => [
  { role: "assistant", content: "", toolCalls: [{ id: "c1", name, arguments: {} }] },
  { role: "tool", name, toolCallId: "c1", content: JSON.stringify({ ok: false, error }) },
  { role: "assistant", content: "", toolCalls: [{ id: "c2", name: "gate", arguments: {} }] },
];
const offers = (messages: Message[]) => [
  ...priorToolCallNames(messages, new Set(), { pending: true }),
];

it("does not take a misnamed tool for one that was offered before, with or without a suggestion", () => {
  const plain = offers(asked("flee_edit_file", "Unknown tool: flee_edit_file"));
  expect(plain).not.toContain("flee_edit_file");
  expect(
    offers(asked("flee_edit_file", 'Unknown tool: flee_edit_file. Did you mean "edit_file"?')),
  ).toEqual(plain);
  // Any other error can come from a tool that was offered.
  expect(offers(asked("edit_file", "Unknown tool: flee_edit_file"))).toContain("edit_file");
});
