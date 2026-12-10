// A WhatsApp bot on the Cloud API. Meta verifies your webhook with a GET handshake, then signs each
// POST with your app secret; the adapter sends the reply from your business number.
import {
  WHATSAPP_PLATFORM,
  createGatewayRunner,
  createGatewayWebhookRegistry,
  createWhatsAppAdapter,
  decodeWhatsAppMessages,
  verifyWhatsAppSignature,
  whatsAppChallenge
} from "@omega/gateway";
import { createSupportBrain } from "./support-desk.ts";

export interface WhatsAppConfig {
  readonly appSecret: string;
  readonly verifyToken: string;
  readonly accessToken: string;
  readonly phoneNumberId: string;
}

export function createWhatsAppWebhook(config: WhatsAppConfig) {
  const runner = createGatewayRunner({
    brain: createSupportBrain(),
    authorize: (source) => source.userId === "15550100" // (1)
  });
  const registry = createGatewayWebhookRegistry({ runner });
  registry.register({
    platform: WHATSAPP_PLATFORM,
    secret: config.appSecret, // (2)
    verify: verifyWhatsAppSignature,
    verifyChallenge: whatsAppChallenge(config.verifyToken), // (3)
    decode: decodeWhatsAppMessages, // (4)
    adapter: createWhatsAppAdapter({
      accessToken: config.accessToken,
      phoneNumberId: config.phoneNumberId // (5)
    })
  });
  return registry;
}
