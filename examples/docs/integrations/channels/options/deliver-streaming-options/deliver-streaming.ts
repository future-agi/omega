// DeliverStreamingOptions: adapter, runner and event. A custom adapter that can edit shows the
// placeholder, the live edits and the chunked final reply.
import {
  createGatewayRunner,
  deliverStreaming,
  type MessageEvent,
  type PlatformAdapter
} from "@omega/gateway";

export async function main() {
  const screen: string[] = [];
  const log: string[] = [];
  const adapter: PlatformAdapter = { // (1)
    platform: "demo",
    maxMessageLength: 40,
    async send(chatId, content) {
      screen.push(content);
      log.push(`send ${JSON.stringify(content)}`);
      return { success: true, messageId: String(screen.length - 1) };
    },
    async edit(chatId, messageId, content) {
      screen[Number(messageId)] = content;
      log.push(`edit ${messageId} ${JSON.stringify(content)}`);
      return { success: true, messageId };
    },
    async typing() { log.push("typing"); }
  };
  const runner = createGatewayRunner({
    authorize: () => true,
    brain: {
      async runTurn({ onProgress }) {
        onProgress?.("Checking your order"); // (2)
        await new Promise((resolve) => setTimeout(resolve, 10));
        return "Order 88 left the warehouse today.\nTracking: ZX-4410-8812, arriving Friday.";
      }
    }
  });
  const event: MessageEvent = {
    source: { platform: "demo", chatId: "c1", userId: "u1", chatType: "dm" },
    text: "Where is order 88?",
    messageId: "m1"
  };
  const result = await deliverStreaming({ adapter, runner, event }); // (3)
  return { result, screen, log };
}

if (process.argv[1] === import.meta.filename) await main();
