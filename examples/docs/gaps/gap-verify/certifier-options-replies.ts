// The recorded turns of the certifier-options example: a check script (the port does not run it)
// and a three-step split, of which the decomposer keeps two.
import { lastUserText, type ModelRequestView, type ReplyOptions } from "@omega/core/testing";

export const MODEL = "openai:gpt-4o-mini";

export function responder() {
  return (view: ModelRequestView): ReplyOptions => {
    const task = lastUserText(view);
    if (task.startsWith("TASK CONTRACT")) return { text: "```bash\n#!/usr/bin/env bash\necho ok\n```" };
    if (task.startsWith("Split into steps")) {
      return { text: JSON.stringify(["Lowercase the text", "Join words with -", "Trim dashes"]) };
    }
    throw new Error(`no recorded turn for: ${task.slice(0, 80)}`);
  };
}
