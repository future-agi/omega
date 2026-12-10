// PlatformWebhookEntry.platform, secret and verify: which requests a registration accepts.
import {
  createGatewayRunner,
  createGatewayWebhookRegistry,
  decodeEchoBody,
  signHmacHeader,
  signTimestampedRequest,
  verifySecretToken,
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
  registry.register({ platform: "echo", decode: decodeEchoBody }); // (1)
  registry.register({
    platform: "crm",
    secret: "crm-shared-token",
    decode: decodeAs("crm"),
    verify: (secret, _rawBody, header) => // (2)
      verifySecretToken(`Bearer ${secret}`, header("authorization"))
  });

  const rawBody = JSON.stringify({ chatId: "c1", text: "hi" });
  const post = async (platform: string, headers: Record<string, string>) =>
    (await registry.handle({ platform, rawBody, header: (name) => headers[name] })).status;
  const signed = (secret: string) => ({
    "x-omega-gateway-signature": signHmacHeader(secret, rawBody)
  });
  const statuses = {
    echoNoSecret: await post("echo", signed("")),
    crmBearer: await post("crm", { authorization: "Bearer crm-shared-token" }),
    crmHmacOnly: await post("crm", signed("crm-shared-token")),
    unknown: await post("sms", {})
  };
  registry.register({ platform: "echo", secret: "rotated-secret", decode: decodeEchoBody }); // (3)
  const echoAfterRotation = await post("echo", signTimestampedRequest("rotated-secret", rawBody));
  return {
    statuses,
    echoAfterRotation,
    platforms: registry.platforms(),
    configured: { echo: registry.configured("echo"), sms: registry.configured("sms") }
  };
}

if (process.argv[1] === import.meta.filename) await main();
