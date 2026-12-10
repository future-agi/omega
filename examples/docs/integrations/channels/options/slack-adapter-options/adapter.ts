// SlackAdapterOptions: botToken and fetch. The adapter posts and updates messages; it has no typing
// indicator.
import { createSlackAdapter } from "@omega/gateway";

export async function main(botToken = process.env.SLACK_BOT_TOKEN ?? "") {
  const apis: string[] = [];
  const slack = createSlackAdapter({
    botToken, // (1)
    fetch: async (url, init) => { // (2)
      apis.push(new URL(String(url)).pathname);
      return fetch(url, init);
    }
  });
  const sent = await slack.send("C0SUPPORT", "Checking order 88...", "1758700001.000100"); // (3)
  const edited = await slack.edit?.("C0SUPPORT", sent.messageId ?? "", "Order 88 left today.");
  const canType = slack.typing !== undefined;
  return { sent, edited, apis, maxMessageLength: slack.maxMessageLength, canType };
}

if (process.argv[1] === import.meta.filename) await main();
