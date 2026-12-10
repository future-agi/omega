// PlatformWebhookEntry.intercept and verifyChallenge: answering a platform's setup handshake.
import {
  createGatewayRunner,
  createGatewayWebhookRegistry,
  decodeEchoBody,
  signHmacHeader,
  type MessageEvent
} from "@omega/gateway";

// decodeEchoBody always reports "echo": stamp this platform on what it decodes.
const decodeAs = (platform: string) => (rawBody: string): MessageEvent => {
  const event = decodeEchoBody(rawBody);
  return { ...event, source: { ...event.source, platform } };
};

export async function main() {
  const runner = createGatewayRunner({
    brain: { runTurn: async () => "ok" },
    authorize: () => true
  });
  const registry = createGatewayWebhookRegistry({ runner });
  registry.register({
    platform: "forms",
    secret: "forms-secret",
    decode: decodeAs("forms"),
    intercept: (rawBody) => { // (1)
      const body = JSON.parse(rawBody) as { type?: string; nonce?: string };
      return body.type === "ping" ? { status: 200, body: { pong: body.nonce } } : undefined;
    },
    verifyChallenge: (query) => // (2)
      query("mode") === "subscribe" && query("token") === "verify-me"
        ? { status: 200, text: query("challenge") ?? "" }
        : undefined
  });

  const signed = (rawBody: string) => ({
    platform: "forms",
    rawBody,
    header: (name: string) =>
      name === "x-omega-gateway-signature" ? signHmacHeader("forms-secret", rawBody) : undefined
  });
  const ping = '{"type":"ping","nonce":"n-7"}';
  const query = (params: string) => {
    const search = new URLSearchParams(params);
    return (name: string) => search.get(name) ?? undefined;
  };
  return {
    signedPing: await registry.handle(signed(ping)),
    unsignedPing: await registry.handle({ ...signed(ping), header: () => undefined }), // (3)
    getOk: registry.handleChallenge({
      platform: "forms",
      query: query("mode=subscribe&token=verify-me&challenge=c-42")
    }),
    getWrongToken: registry.handleChallenge({
      platform: "forms",
      query: query("mode=subscribe&token=nope&challenge=c-42")
    }),
    getUnknown: registry.handleChallenge({ platform: "sms", query: query("") })
  };
}

if (process.argv[1] === import.meta.filename) await main();
