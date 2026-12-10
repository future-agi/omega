// Fix for 503 gateway_not_configured and 404 unknown_platform: register every platform you route to,
// each with its shared secret, and refuse to start without one.
import {
  createGatewayWebhookRegistry,
  decodeEchoBody,
  ECHO_PLATFORM,
  type GatewayRunner
} from "@omega/gateway";

export function webhooksFor(runner: GatewayRunner) {
  const secret = process.env.GATEWAY_WEBHOOK_SECRET;
  if (secret === undefined || secret.length < 32) {
    throw new Error("Set GATEWAY_WEBHOOK_SECRET to the secret the platform signs with."); // (1)
  }
  const webhooks = createGatewayWebhookRegistry({ runner });
  webhooks.register({ platform: ECHO_PLATFORM, secret, decode: decodeEchoBody }); // (2)
  return webhooks;
}
