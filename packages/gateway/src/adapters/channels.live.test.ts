import { describe, expect, it } from "vitest";
import { createSlackAdapter } from "./slack.js";
import { createTelegramAdapter } from "./telegram.js";
import { createWhatsAppAdapter } from "./whatsapp.js";

/**
 * Live smoke tests: each adapter sends one real message through the platform's own API, with your
 * credentials, to a chat you name. Each suite is skipped by name unless its variables are set, so a
 * green run without them says nothing about the platform.
 *
 *   SLACK_BOT_TOKEN=xoxb-... SLACK_TEST_CHANNEL_ID=C0... \
 *   TELEGRAM_BOT_TOKEN=123:abc TELEGRAM_TEST_CHAT_ID=42 \
 *   WHATSAPP_ACCESS_TOKEN=EAA... WHATSAPP_PHONE_NUMBER_ID=1098... WHATSAPP_TEST_RECIPIENT=15550100 \
 *   pnpm --filter @omega/gateway exec vitest run src/adapters/channels.live.test.ts
 *
 * Slack: the bot needs `chat:write` and must be a member of the channel. Telegram: the chat must have
 * started a conversation with the bot. WhatsApp: outside a 24-hour customer window the Cloud API
 * refuses free text (error 131047), and the test reports that refusal as a failure.
 */

const env = process.env;
const stamp = () => `Omega gateway live test ${new Date().toISOString()}`;

const slackReady = Boolean(env.SLACK_BOT_TOKEN && env.SLACK_TEST_CHANNEL_ID);
describe.skipIf(!slackReady)("Slack live (needs SLACK_BOT_TOKEN and SLACK_TEST_CHANNEL_ID)", () => {
  it("posts with chat.postMessage, then edits the same message with chat.update", async () => {
    const adapter = createSlackAdapter({ botToken: env.SLACK_BOT_TOKEN! });
    const channel = env.SLACK_TEST_CHANNEL_ID!;
    const sent = await adapter.send(channel, stamp());
    expect(sent.error).toBeUndefined();
    expect(sent.success).toBe(true);
    expect(sent.messageId).toMatch(/^\d+\.\d+$/);
    const edited = await adapter.edit!(channel, sent.messageId!, `${stamp()} (edited)`);
    expect(edited.success).toBe(true);
  }, 30_000);
});

const telegramReady = Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_TEST_CHAT_ID);
describe.skipIf(!telegramReady)("Telegram live (needs TELEGRAM_BOT_TOKEN and TELEGRAM_TEST_CHAT_ID)", () => {
  it("shows typing, sends with sendMessage, then edits with editMessageText", async () => {
    const adapter = createTelegramAdapter({ botToken: env.TELEGRAM_BOT_TOKEN! });
    const chat = env.TELEGRAM_TEST_CHAT_ID!;
    await adapter.typing!(chat);
    const sent = await adapter.send(chat, stamp());
    expect(sent.error).toBeUndefined();
    expect(sent.success).toBe(true);
    expect(sent.messageId).toMatch(/^\d+$/);
    const edited = await adapter.edit!(chat, sent.messageId!, `${stamp()} (edited)`);
    expect(edited.success).toBe(true);
  }, 30_000);
});

const whatsAppReady = Boolean(env.WHATSAPP_ACCESS_TOKEN && env.WHATSAPP_PHONE_NUMBER_ID && env.WHATSAPP_TEST_RECIPIENT);
describe.skipIf(!whatsAppReady)(
  "WhatsApp live (needs WHATSAPP_ACCESS_TOKEN, WHATSAPP_PHONE_NUMBER_ID and WHATSAPP_TEST_RECIPIENT)",
  () => {
    it("sends a text message through the Cloud API", async () => {
      const adapter = createWhatsAppAdapter({
        accessToken: env.WHATSAPP_ACCESS_TOKEN!,
        phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID!
      });
      const sent = await adapter.send(env.WHATSAPP_TEST_RECIPIENT!, stamp());
      expect(sent.error).toBeUndefined();
      expect(sent.success).toBe(true);
      expect(sent.messageId).toMatch(/^wamid\./);
    }, 30_000);
  }
);
