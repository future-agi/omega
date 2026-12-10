// The recorded turns of the optimizer example: the drafter and the reviewer reply once per run.
import type { ModelRequestView, ReplyOptions } from "@omega/core/testing";

export const MODEL = "openai:gpt-4o-mini";

export function responder() {
  return (view: ModelRequestView): ReplyOptions => {
    if (view.system.startsWith("Draft a reply")) {
      return { text: "Sorry for the delay; it ships today." };
    }
    if (view.system.startsWith("Tighten the draft")) return { text: "Sorry: it ships today." };
    throw new Error(`no recorded turn for: ${view.system.slice(0, 80)}`);
  };
}
