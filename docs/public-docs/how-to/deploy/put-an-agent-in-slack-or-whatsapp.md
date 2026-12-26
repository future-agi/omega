# Put an agent in Slack or WhatsApp
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/deploy/hd/put-an-agent-in-slack-or-whatsapp.ts applies-to=sdk -->

Answer Slack and WhatsApp messages with one agent, from one HTTP server that you run behind a public HTTPS URL.

## When to use

- **Your team or customers already talk in Slack or WhatsApp** ([steps](#steps)).
- **One agent should answer on both** from one server ([Serve both from one route](#serve-both-from-one-route)).
- **Only allowed users may reach the agent** ([Register both platforms](#register-both-platforms)).

<details><summary>Source</summary>

The keyless check runs the server against stand-ins for Slack's and Meta's APIs. A key-gated live test sends one event signed with your real Slack signing secret to the page's server, which answers on OpenAI and posts to a test channel: `OMEGA_DOCS_LIVE=1 OPENAI_API_KEY=... SLACK_BOT_TOKEN=... SLACK_SIGNING_SECRET=... SLACK_TEST_CHANNEL_ID=... node --import tsx --test examples/docs/how-to/deploy/hd/channels.live.test.ts`. It has not been run: no Slack credentials were available. WhatsApp has no live test.

</details>

## When not to use

- **Telegram on your own machine, no public URL** ([Run a Telegram bot](run-a-telegram-bot.md)).
- **Your own web page** ([Stream events to a browser](stream-events-to-a-browser.md)).

## Before you start

- A built checkout: [Installation](../../get-started/installation.md).
- For Slack, an app with its signing secret and a bot token with `chat:write`, subscribed to message events: [Slack set up](../../integrations/channels/slack.md#set-up).
- For WhatsApp, a Meta app with the WhatsApp product: its app secret, an access token, the phone number id, and a verify token you choose: [WhatsApp set up](../../integrations/channels/whatsapp.md#set-up).
- You can serve one platform only. Leave the other's variables unset, and it refuses every request.

## Steps

<!-- steps -->
### Write the brain

<!-- include: examples/docs/how-to/deploy/hd/put-an-agent-in-slack-or-whatsapp.ts#L4-L38 -->
```ts
import { EventEmitter } from "node:events";
import { createServer, type Server } from "node:http";
import { agent, runAgent } from "@omega/core";
import {
  SLACK_PLATFORM,
  WHATSAPP_PLATFORM,
  createGatewayRunner,
  createGatewayWebhookRegistry,
  createSlackAdapter,
  createWhatsAppAdapter,
  decodeSlackEvent,
  decodeWhatsAppMessages,
  slackUrlVerificationIntercept,
  verifySlackSignature,
  verifyWhatsAppSignature,
  whatsAppChallenge,
  type GatewayBrain,
  type GatewayWebhookRegistry,
  type GatewayWebhookResult
} from "@omega/gateway";

// Step 1: the brain runs one agent turn per message.
const onCall = agent({
  name: "On-call assistant",
  instructions: "You answer incident reports. Reply in plain text, two sentences at most.",
  model: "openai:gpt-6-luna"
});

export const brain: GatewayBrain = {
  async runTurn({ sessionKey, source, text }) {
    const run = { sessionId: sessionKey, userId: `${source.platform}:${source.userId}` }; // (1)
    const result = await runAgent(onCall, text, { run });
    return String(result.content);
  }
};
```

<!-- annotations -->
1. The session key names the platform and the chat, such as `slack:dm:D024BE91L`. The `userId` names the platform too, so users of the two platforms stay apart.

### Register both platforms

<!-- include: examples/docs/how-to/deploy/hd/put-an-agent-in-slack-or-whatsapp.ts#L40-L70 -->
```ts
// Step 2: register both platforms, each with its own secret, check, decoder and sender.
export function createChannels(
  env = process.env,
  allowed = new Set(env.ALLOWED_USERS?.split(",")) // (1)
) {
  const runner = createGatewayRunner({
    brain,
    authorize: (source) => allowed.has(`${source.platform}:${source.userId}`)
  });
  const registry = createGatewayWebhookRegistry({ runner });
  registry.register({
    platform: SLACK_PLATFORM,
    secret: env.SLACK_SIGNING_SECRET ?? "",
    verify: verifySlackSignature, // (2)
    intercept: slackUrlVerificationIntercept,
    decode: decodeSlackEvent,
    adapter: createSlackAdapter({ botToken: env.SLACK_BOT_TOKEN ?? "" })
  });
  registry.register({
    platform: WHATSAPP_PLATFORM,
    secret: env.WHATSAPP_APP_SECRET ?? "",
    verify: verifyWhatsAppSignature, // (3)
    verifyChallenge: whatsAppChallenge(env.WHATSAPP_VERIFY_TOKEN ?? ""),
    decode: decodeWhatsAppMessages,
    adapter: createWhatsAppAdapter({
      accessToken: env.WHATSAPP_ACCESS_TOKEN ?? "",
      phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID ?? ""
    })
  });
  return registry;
}
```

<!-- annotations -->
1. Who may use the agent, such as `ALLOWED_USERS=slack:U0ALICE,whatsapp:15551234567`. Everyone else is denied.
2. Slack signs `v0:<timestamp>:<body>` with the signing secret. A timestamp more than five minutes from the server's clock is refused.
3. Meta signs the body with the app secret, in `x-hub-signature-256`.

Each registration also answers its platform's setup handshake: Slack's through `intercept`, Meta's through `verifyChallenge`. With an adapter, the answer goes out through the platform's API, and the webhook answers 202.

### Serve both from one route

<!-- include: examples/docs/how-to/deploy/hd/put-an-agent-in-slack-or-whatsapp.ts#L72-L105 -->
```ts
// A request that fails, say because its caller hangs up, gets 500 and the server goes on. Node logs no reason: catch and log what you need.
EventEmitter.captureRejections = true;

// Step 3: serve both from one route: GET is a setup handshake, POST a delivery.
export function createChannelServer(registry: GatewayWebhookRegistry): Server {
  return createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const route = /^\/gateway\/(slack|whatsapp)\/webhook$/.exec(url.pathname);
    if (route === null) return void res.writeHead(404).end();
    const platform = route[1]!;
    const query = (name: string) => url.searchParams.get(name) ?? undefined;
    const header = (name: string) => [req.headers[name.toLowerCase()]].flat()[0];
    const chunks: Buffer[] = [];
    for await (const chunk of req as AsyncIterable<Buffer>) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString("utf8"); // (1)
    const result: GatewayWebhookResult = req.method === "GET"
      ? registry.handleChallenge({ platform, query }) // (2)
      : await registry.handle({ platform, rawBody, header }).catch((error: unknown) => {
        console.error(error);
        return { status: 500, body: { ok: false } }; // (3)
      });
    if (result.text !== undefined) {
      return void res.writeHead(result.status, { "content-type": "text/plain" }).end(result.text);
    }
    res.writeHead(result.status, { "content-type": "application/json" });
    res.end(JSON.stringify(result.body));
  });
}

export async function main(env = process.env) {
  const server = createChannelServer(createChannels(env));
  await new Promise<void>((resolve) => server.listen(Number(env.PORT ?? 8080), resolve));
  return server;
}
```

<!-- annotations -->
1. Both platforms sign the exact bytes they send. Forward those bytes without re-encoding them.
2. A GET is Meta's handshake. It gets the challenge back as plain text when the verify token matches, and 403 when it does not.
3. A fallback for an exception that rejects `handle`; the platform gets 500. Errors in your callbacks, such as `authorize`, come after the default 202 and go to `console.error`.

Then set Slack's request URL to `https://<your host>/gateway/slack/webhook`, and Meta's callback URL to `https://<your host>/gateway/whatsapp/webhook`.

To decide a run's human approvals from WhatsApp with Approve and Reject buttons, serve an entry with `omega serve`: [Approve a run from the chat](../../integrations/channels/whatsapp.md#omega-serve-approve-a-run-from-the-chat) says who may tap, the 24-hour window and the single-replica rule.
<!-- /steps -->

<details><summary>Source</summary>

The Slack check, its five-minute window, the handshake and the decoder: `packages/gateway/src/adapters/slack.ts:24`, `packages/gateway/src/adapters/slack.ts:31-59`, `packages/gateway/src/adapters/slack.ts:96-125`. The WhatsApp check, the GET handshake and the decoder: `packages/gateway/src/adapters/whatsapp.ts:26-45`, `packages/gateway/src/adapters/whatsapp.ts:103-105`. With an adapter, the registry answers 202 first and delivers the reply in the background: `packages/gateway/src/webhook-registry.ts:233-236`. The session key: `packages/gateway/src/session-key.ts:26-35`.

</details>

## Check that it works

The check starts the server and sends it what Slack and Meta send: each handshake, one message per platform, a retry, a stranger, and two bad signatures, each signed as its platform signs. The platform APIs are stand-ins and the two answers are recorded OpenAI responses, so no key and no network are needed:

<!-- verified-by: examples/docs/how-to/deploy/hd/put-an-agent-in-slack-or-whatsapp.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/deploy/hd/put-an-agent-in-slack-or-whatsapp-check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/deploy/hd/put-an-agent-in-slack-or-whatsapp-check.ts -->
```text
slack handshake    200 {"challenge":"3eZbrw1aBm2rZgRNFdxV"}
slack message      202 {"ok":true,"status":"accepted"}
slack retry        202 {"ok":true,"status":"accepted"}
slack stranger     202 {"ok":true,"status":"accepted"}
slack 10 min old   401 {"ok":false,"reason":"invalid_signature"}
whatsapp handshake 200 1158201444
whatsapp bad token 403 {"ok":false,"reason":"challenge_failed"}
whatsapp message   202 {"ok":true,"status":"accepted"}
whatsapp bad sig   401 {"ok":false,"reason":"invalid_signature"}
sent via slack.com/chat.postMessage: {"channel":"D-U0ALICE","text":"Paging the on-call engineer now. Checkout 502s are logged as an incident."}
sent via graph.facebook.com/messages: {"messaging_product":"whatsapp","recipient_type":"individual","to":"15551234567","type":"text","text":{"body":"The API is up; one region is slow. Updates follow here."},"context":{"message_id":"wamid.in-1"}}
```

Every message gets `202 accepted` first, so the retry and the stranger look the same. Only the two new messages from allowed users reached the model, and each answer went out through its platform's API. The test also checks that bot messages and delivery receipts are ignored, and that an unconfigured platform refuses every request.

To serve real messages, set the variables and run the file itself on a host your public URL reaches:

> [!CAUTION]
> Each answered message calls OpenAI with your key, billed to your account, and sends a real Slack or WhatsApp message.

<!-- verified-by: examples/docs/how-to/deploy/hd/channels.live.test.ts -->
```text title="Needs OpenAI and Slack credentials: run by the key-gated live test, not by CI"
export OPENAI_API_KEY="<your OpenAI API key>" ALLOWED_USERS="slack:<your Slack user id>"
export SLACK_SIGNING_SECRET="<signing secret>" SLACK_BOT_TOKEN="<xoxb token>"
node --import tsx --experimental-loader ./examples/docs/_shared/workspace-resolve.mjs examples/docs/how-to/deploy/hd/put-an-agent-in-slack-or-whatsapp.ts
```

## Variations

<!-- tabs -->
<!-- tab: Answer in the HTTP response -->
Each webhook is answered `202 accepted` at once. To make the request wait and return the outcome (`delivered`, `denied` and so on), set `ackFirst: false` on the entry, if the agent answers inside the platform's deadline. See [Acknowledge first, then answer](../../integrations/channels/slack.md#acknowledge-first-then-answer).
<!-- /tabs -->

## Limits

> [!WARNING]
> **Limits.**
> - The entry answers `202 accepted` before the turn runs (`ackFirst` defaults to `true`). A crash, deploy or serverless freeze before the turn ends loses the message, and the platform does not retry it. If you cannot lose one, set `ackFirst: false` (see Variations) or put a durable queue in front.
> - A failure after the 202 goes to `console.error` (platform and reason, not the text), or to `onDeliveryError`.

## If something goes wrong

- **Slack's URL check fails, or every Slack request gets 401.** `SLACK_SIGNING_SECRET` is not the app's signing secret, or the server's clock is more than five minutes off.
- **Meta's webhook check fails with 403 `challenge_failed`.** `WHATSAPP_VERIFY_TOKEN` is empty or differs from the token you entered in Meta's dashboard.
- **Messages get 202 but no answer arrives.** The 202 only means accepted. A refused send, such as a bad token, is in the server's `console.error`. A sender not in `ALLOWED_USERS` gets no reply at all.
- [Channels and the gateway](../../help/troubleshooting/channels-and-gateway.md) lists other gateway errors.

## Related

<!-- cards -->
- [Slack](../../integrations/channels/slack.md): the Slack adapter's options, and what reaches the agent.
- [WhatsApp](../../integrations/channels/whatsapp.md): the WhatsApp adapter's options, and what reaches the agent.
- [Cookbook 63](../../../../examples/cookbook/63-slack-and-whatsapp-handlers/README.md): the same two platforms, driven from a test.
- [Verify signed webhooks](verify-signed-webhooks.md): the generic signed endpoint, for systems that are not chat platforms.
<!-- /cards -->
