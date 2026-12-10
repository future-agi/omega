// TelegramAdapterOptions: botToken and fetch. The adapter is the outbound side: send, edit, typing.
import { createTelegramAdapter } from "@omega/gateway";

export async function main(botToken = process.env.TELEGRAM_BOT_TOKEN ?? "") {
  const log: string[] = [];
  const telegram = createTelegramAdapter({
    botToken, // (1)
    fetch: async (url, init) => { // (2)
      log.push(String(url).replace(botToken, "<token>"));
      return fetch(url, init);
    }
  });
  const sent = await telegram.send("42", "Checking order 88...", "17"); // (3)
  const edited = await telegram.edit?.("42", sent.messageId ?? "", "Order 88 left today.");
  await telegram.typing?.("42");
  return { sent, edited, log, maxMessageLength: telegram.maxMessageLength };
}

if (process.argv[1] === import.meta.filename) await main();
