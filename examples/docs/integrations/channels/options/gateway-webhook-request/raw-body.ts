// GatewayWebhookRequest: platform, rawBody and header. The signature covers the exact bytes the
// caller sent, so a body parsed and serialized again fails verification.
import {
  createGatewayRunner,
  createGatewayWebhookRegistry,
  decodeEchoBody,
  signTimestampedRequest,
  type HeaderAccessor
} from "@omega/gateway";

export async function main() {
  const runner = createGatewayRunner({
    brain: { runTurn: async () => "ok" },
    authorize: () => true
  });
  const registry = createGatewayWebhookRegistry({ runner });
  registry.register({ platform: "echo", secret: "s", decode: decodeEchoBody });

  const sent = '{ "chatId": "c1", "text": "hi" }'; // (1)
  const stamped = signTimestampedRequest("s", sent);
  const incoming = {
    "X-Omega-Gateway-Signature": stamped["x-omega-gateway-signature"]!,
    "X-Omega-Gateway-Timestamp": stamped["x-omega-gateway-timestamp"]!
  };
  const header: HeaderAccessor = (name) => // (2)
    Object.entries(incoming).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];

  const exact = await registry.handle({ platform: "echo", rawBody: sent, header }); // (3)
  const reserialized = await registry.handle({
    platform: "echo",
    rawBody: JSON.stringify(JSON.parse(sent)),
    header
  });
  const caseSensitive = await registry.handle({
    platform: "echo",
    rawBody: sent,
    header: (name) => (incoming as Record<string, string>)[name]
  });
  return {
    exact: exact.status,
    reserialized: reserialized.status,
    caseSensitive: caseSensitive.status
  };
}

if (process.argv[1] === import.meta.filename) await main();
