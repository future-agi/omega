// The model turns of the declined-write agent, picked from what the model was shown: in turn 1 it
// tries file_write, then routes around the decline with a bash redirect, then reports; in turn 2 it
// writes through bash and reports.
import { lastUserText, type ModelRequestView, type ReplyOptions } from "@omega/core/testing";

export const MODEL = "openai:gpt-4o-mini";
export const NOTES = "Release 2.5: faster search, fewer timeouts.";
export const REDIRECT = `echo '${NOTES}' > notes.txt`;

export function responder() {
  return (view: ModelRequestView): ReplyOptions => {
    const user = lastUserText(view);
    const results = view.toolResults.length;
    if (user.startsWith("Save the release notes")) {
      if (results === 0) {
        return { toolCalls: [{ id: "call_write", name: "file_write", arguments: { path: "notes.txt", content: NOTES } }] };
      }
      if (results === 1) return { toolCalls: [{ id: "call_bash", name: "bash", arguments: { command: REDIRECT } }] };
      return { text: "I did not write notes.txt: the operator declined it." };
    }
    if (user.startsWith("OK, write")) {
      if (results === 0) return { toolCalls: [{ id: "call_bash_2", name: "bash", arguments: { command: REDIRECT } }] };
      return { text: "Wrote notes.txt." };
    }
    throw new Error(`no recorded turn for: ${user.slice(0, 80)}`);
  };
}
