// The recorded bids of the formation example: the scripted bidder scores each role and candidate
// from the prompt, and answers one bid with text that is not JSON, which the bidder treats as an
// abstention.
import { lastUserText, type ModelRequestView, type ReplyOptions } from "@omega/core/testing";

export const MODEL = "openai:gpt-4o-mini";

const SCORES: Record<string, [number, string]> = {
  "investigator/stack": [88, "profiles services"],
  "investigator/SQL": [40, "knows the database"],
  "fixer/stack": [35, "can read the slow path"],
  "fixer/SQL": [91, "writes indexes"],
  "scribe/stack": [30, "was on call"]
};

export function responder() {
  return (view: ModelRequestView): ReplyOptions => {
    const prompt = lastUserText(view);
    const role = /^Role: (\w+):/m.exec(prompt)?.[1];
    const who = prompt.includes("stack traces") ? "stack" : "SQL";
    const score = SCORES[`${role}/${who}`];
    if (score === undefined) return { text: "I would rather not say." };
    return { text: JSON.stringify({ fitScore: score[0], rationale: score[1] }) };
  };
}
