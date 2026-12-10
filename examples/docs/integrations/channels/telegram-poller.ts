// A Telegram bot with no public URL: the poller long-polls getUpdates and answers through the same
// delivery path as the webhook. This example stops after its first reply.
import { createGatewayRunner, createTelegramPoller } from "@omega/gateway";
import { createSupportBrain } from "./support-desk.ts";

export async function main(botToken = process.env.TELEGRAM_BOT_TOKEN ?? "") {
  let replied!: () => void;
  const firstReply = new Promise<void>((resolve) => { replied = resolve; });
  const runner = createGatewayRunner({
    brain: createSupportBrain(),
    authorize: (source) => source.userId === "42",
    onEvent: (event) => { if (event.kind === "replied") replied(); }
  });
  const poller = createTelegramPoller({ botToken, runner }); // (1)
  if (!(await poller.start())) throw new Error("Telegram refused the bot token"); // (2)
  await firstReply;
  poller.stop(); // (3)
}

if (process.argv[1] === import.meta.filename) await main();
