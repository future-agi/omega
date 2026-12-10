// The command behind "Check that it works" on "Let a model delegate": the lead and the society's
// members against recorded OpenAI replies (no key, no network). Each reply is picked by what the
// request shows: a member's system prompt names its lane, and the lead calls the tool on its first
// turn and answers from the tool result on its second. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/multi-agent/hma1/let-a-model-delegate-check.ts
import { type ErrorReply, type ModelRequestView, type ReplyOptions, withRoutedReplay } from "@omega/core/testing";
import { main as lead, type Delegation } from "./let-a-model-delegate.ts";

export const MODEL = "openai:gpt-4o-mini";
export const QUESTION = "Compare our plan tiers: price and seat limit for each.";
export const LANE_ANSWERS: Readonly<Record<string, string>> = {
  prices: "PRICES: Starter $10/month, Team $25/month, Business $60/month.",
  limits: "LIMITS: Starter 3 seats, Team 20 seats, Business unlimited seats."
};

/** The lane a member's request is for, from its system prompt. */
export const laneOf = (view: ModelRequestView) => /Complete subtask (\S+):/.exec(view.system)?.[1];

/** The lead: delegate on the first turn, then answer from what the tool returned. */
export function leadTurn(view: ModelRequestView): ReplyOptions {
  if (view.toolResults.length === 0) {
    return { toolCalls: [{ id: "call_delegate", name: "delegate_to_society", arguments: { task: QUESTION } }] };
  }
  const delegation = JSON.parse(view.toolResults[0]!.output) as Delegation;
  if (delegation.executionSucceeded !== true) return { text: "The research did not finish." };
  return { text: `From ${delegation.completedMemberCount} specialists:\n${delegation.mergedArtifact}` };
}

/** Members answer for their lane; `failLane` makes that lane's model call fail with a 429. */
export function responder(failLane?: string) {
  return (view: ModelRequestView): ReplyOptions | ErrorReply => {
    const lane = laneOf(view);
    if (lane === undefined) return leadTurn(view);
    if (lane === failLane) return { status: 429, message: "rate limited" };
    const text = LANE_ANSWERS[lane];
    if (text === undefined) throw new Error(`no recorded answer for lane ${lane}`);
    return { text };
  };
}

export async function main() {
  return withRoutedReplay(MODEL, responder(), () => lead(QUESTION));
}

if (process.argv[1] === import.meta.filename) await main();
