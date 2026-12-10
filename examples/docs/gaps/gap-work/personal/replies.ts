// Recorded model turns for the personal tools example: write the note, try a terminal command,
// then answer.
import type { ModelRequestView, ReplyOptions } from "@omega/core/testing";

export const MODEL = "openai:gpt-4o-mini";

export function responder() {
  return (view: ModelRequestView): ReplyOptions => {
    const done = view.toolResults.length;
    if (done === 0) {
      const args = { path: "notes.txt", content: "call the courier at 3pm" };
      return { toolCalls: [{ id: "call_01", name: "file_write", arguments: args }] };
    }
    if (done === 1) {
      return { toolCalls: [{ id: "call_02", name: "terminal_exec", arguments: { command: "du", args: ["-sh", "."] } }] };
    }
    return { text: "Saved the note. I did not run du: you declined the terminal command." };
  };
}
