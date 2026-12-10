// GatewayRunnerOptions.dedupeCap: how many message ids the runner remembers.
import { createGatewayRunner } from "@omega/gateway";

export async function main() {
  let turns = 0;
  const runner = createGatewayRunner({
    brain: { runTurn: async () => { turns += 1; return "ok"; } },
    authorize: () => true,
    dedupeCap: 2 // (1)
  });
  const chat = { platform: "telegram", chatId: "5501", userId: "42", chatType: "dm" } as const;
  const send = async (messageId: string, chatId: string = chat.chatId) =>
    (await runner.handle({ source: { ...chat, chatId }, text: "hi", messageId })).status;
  const statuses = [
    await send("1"),
    await send("1"), // (2)
    await send("1", "5502"), // (3)
    await send("2"),
    await send("1") // (4)
  ];
  return { statuses, turns };
}

if (process.argv[1] === import.meta.filename) await main();
