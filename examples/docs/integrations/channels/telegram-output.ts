// The command behind the Telegram page's output block: telegram.ts with the agent's model reply
// recorded and a stand-in for the Bot API, printing each Bot API call the adapter made.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/channels/telegram-output.ts
import { replyExchange, withReplay } from "@omega/core/testing";
import { withPlatformApis } from "./platform-fake.ts";
import { main as example } from "./telegram.ts";

export const RECORDED = [
  replyExchange("openai:gpt-4o-mini", { id: "01", text: "Yes: order 88 left the warehouse this morning." })
];

export async function main() {
  const { result: run } = await withReplay({ exchanges: RECORDED }, () =>
    withPlatformApis(() => example("123456:demo-token"))
  );
  for (const call of run.calls) console.log(`Bot API ${call.api} ${JSON.stringify(call.body)}`);
  return run;
}

if (process.argv[1] === import.meta.filename) await main();
