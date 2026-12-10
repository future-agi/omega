// MessageEvent and MessageSource: the decoded message the runner takes, and what the brain gets
// from it. Build one yourself for a platform the gateway has no decoder for.
import { createGatewayRunner, type MessageEvent } from "@omega/gateway";

export async function main() {
  const seen: unknown[] = [];
  const runner = createGatewayRunner({
    authorize: (source) => source.userId === "U7",
    brain: {
      async runTurn(input) {
        seen.push(input);
        return "Noted: I will check the refund.";
      }
    }
  });
  const event: MessageEvent = {
    source: {
      platform: "support-chat", // (1)
      chatId: "room-3",
      userId: "U7",
      userName: "Ana", // (2)
      chatType: "group", // (3)
      threadId: "ticket-88" // (4)
    },
    text: "Any news on my refund?",
    messageId: "msg-501", // (5)
    replyToMessageId: "msg-499" // (6)
  };
  const first = await runner.handle(event);
  const again = await runner.handle(event);
  return { first, again, seen };
}

if (process.argv[1] === import.meta.filename) await main();
