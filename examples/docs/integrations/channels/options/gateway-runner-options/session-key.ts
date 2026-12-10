// GatewayRunnerOptions.sessionKey: the default key per chat type, and a custom key that gives a
// whole group one shared session.
import { buildSessionKey, createGatewayRunner, type MessageEvent } from "@omega/gateway";

export async function main() {
  const brain = { runTurn: async ({ sessionKey }: { sessionKey: string }) => sessionKey };
  const inGroup = (userId: string, threadId?: string): MessageEvent => ({
    source: {
      platform: "telegram",
      chatId: "-100200",
      userId,
      chatType: "group",
      ...(threadId !== undefined ? { threadId } : {})
    },
    text: "status?"
  });
  const dm: MessageEvent = {
    source: { platform: "telegram", chatId: "42", userId: "42", chatType: "dm" },
    text: "status?"
  };

  const byDefault = createGatewayRunner({ brain, authorize: () => true }); // (1)
  const perGroup = createGatewayRunner({
    brain,
    authorize: () => true,
    sessionKey: (event) => `${event.source.platform}:${event.source.chatId}` // (2)
  });
  const events = [dm, inGroup("7"), inGroup("8"), inGroup("7", "topic:9")];
  const keys = async (runner: typeof byDefault) =>
    Promise.all(events.map(async (event) => (await runner.handle(event)).sessionKey));
  return {
    byDefault: await keys(byDefault),
    perGroup: await keys(perGroup),
    built: events.map((event) => buildSessionKey(event.source))
  };
}

if (process.argv[1] === import.meta.filename) await main();
