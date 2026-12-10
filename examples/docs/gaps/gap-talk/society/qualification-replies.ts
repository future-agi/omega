// The recorded turns of the qualification example: the lead calls the team tool, then claims the
// team confirmed the release, which the tool result contradicts.
import type { ModelRequestView, ReplyOptions } from "@omega/core/testing";

export const MODEL = "openai:gpt-4o-mini";
export const CLAIM = "The team confirmed 2.4.0 is ready to ship.";

export function responder() {
  return (view: ModelRequestView): ReplyOptions => {
    if (view.toolResults.length === 0) {
      const args = { version: "2.4.0" };
      const call = { id: "call_1", name: "check_release_with_team", arguments: args };
      return { toolCalls: [call] };
    }
    return { text: CLAIM };
  };
}
