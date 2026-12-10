// The recorded turn of the spec-checks example: the contract an extractor model proposes from the
// task. It names one deliverable the task never mentions, which the parser drops.
import type { ModelRequestView, ReplyOptions } from "@omega/core/testing";

export const MODEL = "openai:gpt-4o-mini";
export const CONTRACT = {
  deliverables: ["summarize.mjs", "notes.txt"],
  statedCheck: { command: "node summarize.mjs", expected: { kind: "equals_text", text: "total=42" } },
  properties: [],
  sizeLimits: []
};

export function responder() {
  return (view: ModelRequestView): ReplyOptions => {
    if (view.system.startsWith("You are a strict, INDEPENDENT verification-contract extractor")) {
      return { text: "```json\n" + JSON.stringify(CONTRACT) + "\n```" };
    }
    throw new Error(`no recorded turn for: ${view.system.slice(0, 80)}`);
  };
}
