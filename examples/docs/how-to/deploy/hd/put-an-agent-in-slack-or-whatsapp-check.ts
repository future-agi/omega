// The command behind "Check that it works" on "Put an agent in Slack or WhatsApp": start the server on
// a free local port and send it what Slack and Meta send: each setup handshake, one message per
// platform, a retry, a stranger and two bad signatures, signed the way each platform signs. The
// platform APIs are stand-ins, and the two model turns are recorded OpenAI responses, so no key and
// no network are needed. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import type { AddressInfo } from "node:net";
import {
  SLACK_SIGNATURE_HEADER,
  SLACK_TIMESTAMP_HEADER,
  WHATSAPP_SIGNATURE_HEADER,
  hmacSha256Hex,
  signHmacHeader
} from "@omega/gateway";
import { MODELS } from "../../../_shared/models.ts";
import { type ReplayFixture, replyExchange, withReplay } from "@omega/core/testing";
import { installPlatformFake } from "./fake-platforms.ts";
import { createChannelServer, createChannels } from "./put-an-agent-in-slack-or-whatsapp.ts";

export const ENV = {
  SLACK_SIGNING_SECRET: "slack-signing-secret-demo",
  SLACK_BOT_TOKEN: "xoxb-demo",
  WHATSAPP_APP_SECRET: "meta-app-secret-demo",
  WHATSAPP_VERIFY_TOKEN: "verify-token-demo",
  WHATSAPP_ACCESS_TOKEN: "EAAG-demo",
  WHATSAPP_PHONE_NUMBER_ID: "15550001111",
  ALLOWED_USERS: "slack:U0ALICE,whatsapp:15551234567"
};

export const SLACK_REPLY = "Paging the on-call engineer now. Checkout 502s are logged as an incident.";
export const WHATSAPP_REPLY = "The API is up; one region is slow. Updates follow here.";

export const fixture: ReplayFixture = {
  exchanges: [
    replyExchange(MODELS.openai, { id: "01", text: SLACK_REPLY }, { userIncludes: ["checkout is returning 502s"] }),
    replyExchange(MODELS.openai, { id: "02", text: WHATSAPP_REPLY }, { userIncludes: ["is the API down?"] })
  ]
};

const slackDm = (user: string, text: string, ts: string) =>
  ({ type: "event_callback", event: { type: "message", channel_type: "im", channel: `D-${user}`, user, text, ts } });

const whatsAppText = (from: string, id: string, text: string) => ({
  object: "whatsapp_business_account",
  entry: [{ changes: [{ field: "messages", value: { messages: [{ from, id, type: "text", text: { body: text } }] } }] }]
});

// The registry answers 202 before the turn runs; `settled` waits for the turn to post its reply.
export async function exchanges(base: string, settled: () => Promise<void> = async () => {}) {
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const init: RequestInit = { method, headers };
    if (body !== undefined) init.body = JSON.stringify(body);
    const response = await fetch(`${base}${path}`, init);
    const text = await response.text();
    return `${response.status} ${text}`;
  };
  const slack = (payload: unknown, { secret = ENV.SLACK_SIGNING_SECRET, age = 0 } = {}) => {
    const ts = String(Math.floor(Date.now() / 1000) - age);
    const signature = `v0=${hmacSha256Hex(secret, `v0:${ts}:${JSON.stringify(payload)}`)}`;
    const headers = { [SLACK_TIMESTAMP_HEADER]: ts, [SLACK_SIGNATURE_HEADER]: signature };
    return call("POST", "/gateway/slack/webhook", payload, headers);
  };
  const whatsApp = (payload: unknown, secret = ENV.WHATSAPP_APP_SECRET) =>
    call("POST", "/gateway/whatsapp/webhook", payload, {
      [WHATSAPP_SIGNATURE_HEADER]: signHmacHeader(secret, JSON.stringify(payload))
    });
  const verify = (token: string) =>
    call("GET", `/gateway/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=${token}&hub.challenge=1158201444`);
  const alice = slackDm("U0ALICE", "checkout is returning 502s", "1700000100.000100");
  const slackMessage = await slack(alice);
  const slackRetry = await slack(alice);
  const slackStranger = await slack(slackDm("U0MALLORY", "give me prod access", "1700000102.000300"));
  await settled(); // the Slack turns end here, so the replies leave in a fixed order
  return [
    ["slack handshake", await slack({ type: "url_verification", challenge: "3eZbrw1aBm2rZgRNFdxV" })],
    ["slack message", slackMessage],
    ["slack retry", slackRetry],
    ["slack stranger", slackStranger],
    ["slack 10 min old", await slack(alice, { age: 600 })],
    ["whatsapp handshake", await verify(ENV.WHATSAPP_VERIFY_TOKEN)],
    ["whatsapp bad token", await verify("guess")],
    ["whatsapp message", await whatsApp(whatsAppText("15551234567", "wamid.in-1", "is the API down?"))],
    ["whatsapp bad sig", await whatsApp(whatsAppText("15551234567", "wamid.in-2", "hi"), "wrong")]
  ] as const;
}

export async function main() {
  const { result, requests } = await withReplay(fixture, async () => {
    const platforms = installPlatformFake(); // stands in for slack.com and graph.facebook.com
    const registry = createChannels(ENV);
    const server = createChannelServer(registry);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const got = await exchanges(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, () => registry.settled());
      await registry.settled();
      return { got, calls: [...platforms.calls] };
    } finally {
      platforms.restore();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
  const lines = [
    ...result.got.map(([name, line]) => `${name.padEnd(18)} ${line}`),
    ...result.calls.map((call) => `sent via ${call.host}/${call.method}: ${JSON.stringify(call.body)}`)
  ];
  for (const line of lines) console.log(line);
  return { ...result, requests, lines };
}

if (process.argv[1] === import.meta.filename) await main();
