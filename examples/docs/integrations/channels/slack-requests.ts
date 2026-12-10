// What Slack sends: three signed requests to the Slack webhook of slack.ts, signed the way Slack
// signs them, so the page can show what the registry answers.
import { SLACK_PLATFORM, hmacSha256Hex } from "@omega/gateway";
import { createSlackWebhook } from "./slack.ts";

export async function main(
  signingSecret = "your-app-signing-secret",
  botToken = process.env.SLACK_BOT_TOKEN ?? ""
) {
  const registry = createSlackWebhook(signingSecret, botToken);
  const deliver = async (payload: object) => {
    const rawBody = JSON.stringify(payload);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = `v0=${hmacSha256Hex(signingSecret, `v0:${timestamp}:${rawBody}`)}`; // (1)
    const headers: Record<string, string> = {
      "x-slack-request-timestamp": timestamp,
      "x-slack-signature": signature
    };
    return registry.handle({ platform: SLACK_PLATFORM, rawBody, header: (name) => headers[name] });
  };
  const message = (extra: object) => ({
    type: "event_callback",
    event: { type: "message", channel: "D0C1", channel_type: "im", user: "U024BE7LH", ...extra }
  });
  const answers = {
    urlCheck: await deliver({ type: "url_verification", challenge: "3eZbrw1aB" }), // (2)
    message: await deliver(message({ text: "Is order 88 shipped?", ts: "1758700001.000100" })),
    botEcho: await deliver(message({ text: "Yes.", bot_id: "B01", ts: "1758700002.000200" })) // (3)
  };
  await registry.settled(); // the 202 came first; wait for the reply to be posted
  for (const [name, answer] of Object.entries(answers)) {
    console.log(`${name.padEnd(8)} ${answer.status} ${JSON.stringify(answer.body)}`);
  }
  return answers;
}

if (process.argv[1] === import.meta.filename) await main();
