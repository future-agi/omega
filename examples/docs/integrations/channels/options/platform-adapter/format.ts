// PlatformAdapter: the outbound side of a platform. An adapter without edit gets one final reply,
// cut into messages of at most maxMessageLength characters, then each one formatted.
import { createGatewayRunner, deliverStreaming, type PlatformAdapter } from "@omega/gateway";

export async function main() {
  const sent: { chatId: string; content: string; replyTo?: string }[] = [];
  const adapter: PlatformAdapter = {
    platform: "sms", // (1)
    maxMessageLength: 30, // (2)
    formatMessage: (content) => content.replaceAll("**", ""), // (3)
    async send(chatId, content, replyTo) { // (4)
      sent.push({ chatId, content, ...(replyTo !== undefined ? { replyTo } : {}) });
      return { success: true };
    }
  };
  const runner = createGatewayRunner({
    authorize: () => true,
    brain: { runTurn: async () => "**Order 88** ships today.\nTracking: ZX-4410-8812." }
  });
  await deliverStreaming({
    adapter,
    runner,
    event: {
      source: { platform: "sms", chatId: "+15550100", userId: "+15550100", chatType: "dm" },
      text: "Where is order 88?",
      messageId: "sms-7"
    }
  });
  return sent;
}

if (process.argv[1] === import.meta.filename) await main();
