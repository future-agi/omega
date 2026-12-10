// PlatformWebhookEntry.adapter: with an outbound adapter the reply is sent through it and the
// webhook answers 202 at once and the turn runs in the background; without one the reply rides in
// the response.
import {
  createGatewayRunner,
  createGatewayWebhookRegistry,
  decodeEchoBody,
  signTimestampedRequest,
  type MessageEvent,
  type PlatformAdapter
} from "@omega/gateway";

// decodeEchoBody always reports "echo": stamp this platform on what it decodes.
const decodeAs = (platform: string) => (rawBody: string): MessageEvent => {
  const event = decodeEchoBody(rawBody);
  return { ...event, source: { ...event.source, platform } };
};

export async function main() {
  const outbox: string[] = [];
  const pushChannel: PlatformAdapter = { // (1)
    platform: "push",
    maxMessageLength: 1000,
    async send(chatId, content) {
      outbox.push(`${chatId}: ${content}`);
      return { success: true };
    }
  };
  const runner = createGatewayRunner({
    brain: { runTurn: async ({ text }) => `You said ${text}.` },
    authorize: (source) => source.userId !== "blocked"
  });
  const registry = createGatewayWebhookRegistry({ runner }); // (2)
  registry.register({ platform: "echo", secret: "s1", decode: decodeEchoBody });
  registry.register({
    platform: "push",
    secret: "s2",
    replayWindowSec: 300, // (3)
    decode: decodeAs("push"), // (4)
    adapter: pushChannel
  });

  const post = (platform: string, secret: string, payload: object) => {
    const rawBody = JSON.stringify(payload);
    const headers = signTimestampedRequest(secret, rawBody);
    return registry.handle({ platform, rawBody, header: (name) => headers[name] });
  };
  const inline = await post("echo", "s1", { chatId: "c1", text: "hi" });
  const viaAdapter = await post("push", "s2", { chatId: "c1", text: "hi" });
  const deniedViaAdapter = await post("push", "s2", { chatId: "c2", userId: "blocked", text: "hi" });
  await registry.settled(); // (5)
  return { inline, viaAdapter, deniedViaAdapter, outbox };
}

if (process.argv[1] === import.meta.filename) await main();
