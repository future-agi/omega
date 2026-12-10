// The command behind the WhatsApp page's output block: whatsapp-requests.ts with the agent's model
// reply recorded and a stand-in for the Cloud API, printing each API call the adapter made.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/channels/whatsapp-output.ts
import { replyExchange, withReplay } from "@omega/core/testing";
import { withPlatformApis } from "./platform-fake.ts";
import { main as requests } from "./whatsapp-requests.ts";

export const RECORDED = [
  replyExchange("openai:gpt-4o-mini", { id: "01", text: "Yes: order 88 left the warehouse this morning." })
];

export const CONFIG = {
  appSecret: "your-meta-app-secret",
  verifyToken: "the-verify-token-you-chose",
  accessToken: "EAAG-demo",
  phoneNumberId: "1098765432"
};

export async function main() {
  const { result: run } = await withReplay({ exchanges: RECORDED }, () => withPlatformApis(() => requests(CONFIG)));
  for (const call of run.calls) {
    console.log(`Cloud API ${new URL(call.url).pathname} ${call.headers.authorization} ${JSON.stringify(call.body)}`);
  }
  return run;
}

if (process.argv[1] === import.meta.filename) await main();
