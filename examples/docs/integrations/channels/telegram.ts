// A Telegram webhook bot. Telegram POSTs each update to your server with the secret token you gave
// setWebhook; the registry checks it, the runner admits one user, and the adapter answers.
import {
  TELEGRAM_PLATFORM,
  TELEGRAM_SECRET_TOKEN_HEADER,
  createGatewayRunner,
  createGatewayWebhookRegistry,
  createTelegramAdapter,
  decodeTelegramUpdate,
  verifyTelegramSecretToken
} from "@omega/gateway";
import { createSupportBrain } from "./support-desk.ts";

export function createTelegramWebhook(botToken: string, secretToken: string) {
  const runner = createGatewayRunner({
    brain: createSupportBrain(),
    authorize: (source) => source.userId === "42" // (1)
  });
  const registry = createGatewayWebhookRegistry({ runner });
  registry.register({
    platform: TELEGRAM_PLATFORM,
    secret: secretToken, // (2)
    verify: verifyTelegramSecretToken,
    decode: decodeTelegramUpdate, // (3)
    adapter: createTelegramAdapter({ botToken }) // (4)
  });
  return registry;
}

export async function main(
  botToken = process.env.TELEGRAM_BOT_TOKEN ?? "",
  secretToken = "the-secret-token-you-gave-setWebhook"
) {
  const registry = createTelegramWebhook(botToken, secretToken);
  const update = {
    update_id: 9001,
    message: {
      message_id: 17,
      from: { id: 42, username: "ana" },
      chat: { id: 42, type: "private" },
      text: "Is order 88 shipped?"
    }
  };
  const result = await registry.handle({
    platform: TELEGRAM_PLATFORM,
    rawBody: JSON.stringify(update),
    header: (name) => (name === TELEGRAM_SECRET_TOKEN_HEADER ? secretToken : undefined) // (5)
  });
  await registry.settled(); // the 202 came first; wait for the reply to be sent
  console.log(`webhook answered ${result.status} ${JSON.stringify(result.body)}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
