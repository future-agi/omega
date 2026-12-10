// TelegramPollOnceDeps: one getUpdates call, for a polling loop of your own.
import { pollTelegramOnce, type MessageEvent } from "@omega/gateway";

export async function main(botToken = process.env.TELEGRAM_BOT_TOKEN ?? "") {
  const received: MessageEvent[] = [];
  const offsets: number[] = [];
  let offset = 0;
  for (let round = 0; round < 2; round += 1) {
    offset = await pollTelegramOnce(
      { fetch, botToken, offset, timeoutSec: 0 }, // (1)
      async (event) => { received.push(event); } // (2)
    );
    offsets.push(offset); // (3)
  }
  return { offsets, received };
}

if (process.argv[1] === import.meta.filename) await main();
