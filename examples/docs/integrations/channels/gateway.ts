// The gateway page's minimal example: the support-desk brain behind the gateway runner. The runner
// admits one customer, drops a redelivered message and denies everyone else.
import { createGatewayRunner, type MessageEvent } from "@omega/gateway";
import { createSupportBrain } from "./support-desk.ts";

export async function main() {
  const runner = createGatewayRunner({
    brain: createSupportBrain(),
    authorize: (source) => source.userId === "cust-1" // (1)
  });

  const dm = { platform: "echo", chatId: "cust-1", userId: "cust-1", chatType: "dm" } as const;
  const inbox: MessageEvent[] = [
    { source: dm, text: "Invoice INV-2207 was charged twice.", messageId: "m1" },
    { source: dm, text: "Invoice INV-2207 was charged twice.", messageId: "m1" }, // (2)
    { source: dm, text: "Which invoice did I mention?", messageId: "m2" },
    { source: { ...dm, chatId: "c-9", userId: "c-9" }, text: "Refund me.", messageId: "m3" } // (3)
  ];
  const results = [];
  for (const message of inbox) {
    const result = await runner.handle(message); // (4)
    console.log(`${result.status.padEnd(9)} ${result.sessionKey} ${result.reply ?? ""}`.trimEnd());
    results.push(result);
  }
  return results;
}

if (process.argv[1] === import.meta.filename) await main();
