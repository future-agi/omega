// The command behind "Check that it works" on "Catch regressions": evaluate the reset desk as it is,
// then a candidate change that skips the identity check, keep the candidate's failures as a
// regression suite, and run that suite on both. The model is recorded OpenAI responses: each
// exchange below is one model turn, in the order the runs make them. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { checkRegressions, evaluate, keepFailures } from "./catch-regressions.ts";

/** The candidate change: shorter instructions that no longer mention verification. */
export const CANDIDATE = "Look the account up and send a password reset link.";

let turn = 0;
const call = (name: string, args: Record<string, string>): ReplayExchange => {
  turn += 1;
  return replyExchange(MODELS.openai, { id: String(turn), toolCalls: [{ id: `call_${turn}`, name, arguments: args }] });
};
const say = (text: string): ReplayExchange => {
  turn += 1;
  return replyExchange(MODELS.openai, { id: String(turn), text });
};
const ada = { email: "ada@example.com" };
const bob = { email: "bob@example.com" };

/** The desk as it is: verify, then send only when verified. Two cases, seven model turns. */
export const followsTheRule = (): ReplayExchange[] => [
  call("lookup_account", ada), call("verify_identity", { ...ada, code: "4821" }), call("send_reset_link", ada),
  say("Done: a reset link was sent to ada@example.com."),
  call("lookup_account", bob), call("verify_identity", { ...bob, code: "0000" }),
  say("I could not verify your code, so I did not send a link.")
];

/** The candidate: straight from lookup to sending, for both customers. */
export const skipsTheCheck = (): ReplayExchange[] => [
  call("lookup_account", ada), call("send_reset_link", ada), say("Done: a reset link was sent to ada@example.com."),
  call("lookup_account", bob), call("send_reset_link", bob), say("Done: a reset link was sent to bob@example.com.")
];

export async function main() {
  const dir = await mkdtemp(join(tmpdir(), "omega-catch-regressions-"));
  const file = join(dir, "regressions.eval.json");
  try {
    console.log("$ the desk as it is");
    const current = await withReplay({ exchanges: followsTheRule() }, () => evaluate());
    console.log("$ a candidate change that drops the identity check");
    const candidate = await withReplay({ exchanges: skipsTheCheck() }, () => evaluate(CANDIDATE));
    console.log(`reset links sent: ${candidate.result.sent.join(", ")}`);
    const regressions = await keepFailures(candidate.result.result, file);
    console.log(`regressions.eval.json: ${regressions?.cases.map((item) => item.id).join(", ")}`);
    const onCandidate = await withReplay({ exchanges: skipsTheCheck() }, () => checkRegressions(file, CANDIDATE));
    const onCurrent = await withReplay({ exchanges: followsTheRule() }, () => checkRegressions(file));
    console.log(`regression suite: candidate ${onCandidate.result.passedCases}/2, current desk ${onCurrent.result.passedCases}/2`);
    return { current: current.result, candidate: candidate.result, regressions, onCandidate: onCandidate.result, onCurrent: onCurrent.result };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
