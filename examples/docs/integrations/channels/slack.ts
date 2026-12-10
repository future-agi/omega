// A Slack bot on the Events API. Slack signs each request with your app's signing secret; the
// registry checks it, answers the URL check, and the adapter posts the reply with the bot token.
import {
  SLACK_PLATFORM,
  createGatewayRunner,
  createGatewayWebhookRegistry,
  createSlackAdapter,
  decodeSlackEvent,
  slackUrlVerificationIntercept,
  verifySlackSignature
} from "@omega/gateway";
import { createSupportBrain } from "./support-desk.ts";

export function createSlackWebhook(signingSecret: string, botToken: string) {
  const runner = createGatewayRunner({
    brain: createSupportBrain(),
    authorize: (source) => source.userId === "U024BE7LH" // (1)
  });
  const registry = createGatewayWebhookRegistry({ runner });
  registry.register({
    platform: SLACK_PLATFORM,
    secret: signingSecret, // (2)
    verify: verifySlackSignature,
    intercept: slackUrlVerificationIntercept, // (3)
    decode: decodeSlackEvent, // (4)
    adapter: createSlackAdapter({ botToken }) // (5)
  });
  return registry;
}
