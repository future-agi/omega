// The command behind the team output block: team.ts against two recorded OpenAI replies.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/orchestration/handoffs-and-teams/team-output.ts
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./team.ts";

const MODEL = "openai:gpt-4o-mini";

export const RECORDED = [
  replyExchange(MODEL, { id: "01", text: "version: 2.4.0\nfix: retry loop in upload()" }),
  replyExchange(
    MODEL,
    { id: "02", text: "2.4.0: fixed the retry loop in upload()." },
    { userIncludes: ["version: 2.4.0\nfix: retry loop in upload()"] }
  )
];

export async function main() {
  return withReplay({ exchanges: RECORDED }, example);
}

if (process.argv[1] === import.meta.filename) await main();
