// Run adversarial-verify.ts with no API key. Four requests: the agent answers, the skeptic finds a
// flaw, the agent answers again with the flaw in front of it, and the skeptic accepts.
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./adversarial-verify.ts";

export const RECORDED: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, { id: "01", text: "381" }),
  replyExchange(MODELS.openai, { id: "02", text: "VERDICT: WRONG\nFLAW: 17 * 23 is 391, not 381." }),
  replyExchange(MODELS.openai, { id: "03", text: "391" }, { userIncludes: ["17 * 23 is 391"] }),
  replyExchange(MODELS.openai, { id: "04", text: "VERDICT: CORRECT" })
];

export async function main() {
  return withReplay({ exchanges: RECORDED }, example);
}

if (process.argv[1] === import.meta.filename) await main();
