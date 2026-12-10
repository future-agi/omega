// The request checks against the examples the vendors publish. Slack's request-signing guide and
// GitHub's webhook guide each print a secret, a body and the signature it must give. Meta signs
// WhatsApp webhooks with the same `X-Hub-Signature-256` scheme as GitHub, so GitHub's example checks
// the WhatsApp verifier too. Telegram has no signature: it repeats your secret token in a header.
import {
  SLACK_SIGNATURE_HEADER,
  SLACK_TIMESTAMP_HEADER,
  TELEGRAM_SECRET_TOKEN_HEADER,
  WHATSAPP_SIGNATURE_HEADER,
  verifySlackSignature,
  verifyTelegramSecretToken,
  verifyWhatsAppSignature
} from "@omega/gateway";

// Slack: "Verifying requests from Slack", the worked example (a slash command).
const SLACK = {
  secret: "8f742231b10e8888abcd99yyyzzz85a5", // Slack's published test secret (request-signing guide), not a credential
  timestamp: "1531420618",
  body:
    "token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&team_domain=testteamnow&channel_id=G8PSS9T3V" +
    "&channel_name=foobar&user_id=U2CERLKJA&user_name=roadrunner&command=%2Fwebhook-collect&text=" +
    "&response_url=https%3A%2F%2Fhooks.slack.com%2Fcommands%2FT1DC2JH3J%2F397700885554%2F96rGlfmibIGlgcZRskXaIFfN" +
    "&trigger_id=398738663015.47445629121.803a0bc887a14d10d2c447fce8b6703c",
  signature: "v0=a2114d57b48eac39b9ad189dd8316235a7b4a8d21a10bd27519666489c69b503"
};

// GitHub: "Validating webhook deliveries", the test values.
const HUB = {
  secret: "It's a Secret to Everybody", // GitHub's published test secret ("Validating webhook deliveries"), not a credential
  body: "Hello, World!",
  signature: "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17"
};

export async function main() {
  const slackHeaders: Record<string, string> = {
    [SLACK_TIMESTAMP_HEADER]: SLACK.timestamp,
    [SLACK_SIGNATURE_HEADER]: SLACK.signature
  };
  const slack = (body: string, nowSec: number) =>
    verifySlackSignature(SLACK.secret, body, (name) => slackHeaders[name], nowSec * 1000); // (1)
  const sentAt = Number(SLACK.timestamp);
  const hub = (body: string) =>
    verifyWhatsAppSignature(HUB.secret, body, (name) => (name === WHATSAPP_SIGNATURE_HEADER ? HUB.signature : undefined));
  const telegram = (sent: string) =>
    verifyTelegramSecretToken("s3cret-token", "", (name) => (name === TELEGRAM_SECRET_TOKEN_HEADER ? sent : undefined)); // (2)

  const checks = {
    "slack: the published example": slack(SLACK.body, sentAt + 1),
    "slack: one byte changed": slack(SLACK.body.replace("foobar", "foobaz"), sentAt + 1),
    "slack: replayed 6 minutes later": slack(SLACK.body, sentAt + 360), // (3)
    "whatsapp: GitHub's published example": hub(HUB.body),
    "whatsapp: one byte changed": hub("Hello, World?"),
    "telegram: the token you set": telegram("s3cret-token"),
    "telegram: another token": telegram("s3cret-tokem")
  };
  for (const [name, ok] of Object.entries(checks)) console.log(`${ok ? "accepted" : "refused "}  ${name}`);
  return checks;
}

if (process.argv[1] === import.meta.filename) await main();
