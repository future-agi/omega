// The command behind the Slack page's output block: slack-requests.ts with the agent's model reply
// recorded and a stand-in for the Slack Web API, printing each API call the adapter made.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/channels/slack-output.ts
import { replyExchange, withReplay } from "@omega/core/testing";
import { withPlatformApis } from "./platform-fake.ts";
import { main as requests } from "./slack-requests.ts";

export const RECORDED = [
  replyExchange("openai:gpt-4o-mini", { id: "01", text: "Yes: order 88 left the warehouse this morning." })
];

export async function main() {
  const { result: run } = await withReplay({ exchanges: RECORDED }, () =>
    withPlatformApis(() => requests("your-app-signing-secret", "xoxb-demo"))
  );
  for (const call of run.calls) {
    console.log(`Slack API ${call.api} ${call.headers.authorization} ${JSON.stringify(call.body)}`);
  }
  return run;
}

if (process.argv[1] === import.meta.filename) await main();
