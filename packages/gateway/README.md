# @omega/gateway

The messaging gateway library. It turns messages from a chat platform into turns of an Omega agent: platform adapters decode and verify each inbound message, the runner applies your allowlist, de-duplicates by message id and keeps one session per sender, and your "brain" (any function that runs a turn) produces the reply. The package holds no model and no agent.

It is open source (Apache-2.0) but not published to npm yet. Build the repository (`pnpm install && pnpm build`) and import the built package.

## What is in it

- `createGatewayRunner`: the per-message pipeline. Its `authorize` callback decides who may talk to the agent; by default nobody may.
- `createGatewayWebhookRegistry`: an HTTP-framework-neutral webhook handler. Register a platform with its secret and decoder; it verifies signatures on the raw body and answers every refusal with a status code and a JSON body.
- Platform adapters: `createTelegramAdapter`, `createTelegramPoller` (long polling), `createSlackAdapter` and `createWhatsAppAdapter`, with their signature checks (`verifySlackSignature`, `verifyWhatsAppSignature`, `verifyTelegramSecretToken`). The generic `echo` platform (`decodeEchoBody`, `signTimestampedRequest`) is for your own services.
- Pairing: `createPairingGate` and `createPairingStore` (plus file-backed stores) for one-time access codes.
- Reply formatting: `toSlackMrkdwn`, `toTelegramHtml`, `toWhatsAppText` and `toEmailHtml` convert the agent's Markdown to each platform's formatting, and `formatChunks` chunks a reply before formatting each chunk, so no tag is cut. The Slack, Telegram and WhatsApp adapters format through `formatMessage` by default; `format: "plain"` sends text as it is.

For a WhatsApp webhook, pass the buffered request bytes (`Uint8Array` or Node `Buffer`) to `verifyWhatsAppSignature(secret, bytes, header)` before decoding JSON. The verifier also accepts UTF-8 strings for existing callers. The adapters can be mounted in your own HTTP server or through the [agent server](../agent-server/README.md). The `omega gateway` command uses this package's runner and Telegram poller to run a Telegram bot for **one** operator (see [Telegram DM bot](../../docs/public-docs/deploy/gateway-bot.md)). `omega gateway connect|approve|status|disconnect` configure a gateway hosted by the Omega server daemon, which **needs a hosted Omega server**.

## Example

From [cookbook 62](../../examples/cookbook/62-signed-webhook-agent/README.md), which runs without an API key: a runner that only lets listed user ids through, behind a registry that only accepts requests signed with the shared secret.

<!-- include: examples/cookbook/62-signed-webhook-agent/index.mjs#L71-L83 -->
```js
//    registry maps a platform name to its secret and decoder. `echo` is the generic platform: a JSON
//    body { chatId, userId, text, messageId }. By default it refuses a request whose signed timestamp
//    is more than 300 seconds from now, so the sender uses signTimestampedRequest.
export function createGateway({ brain, secret = DEMO_SECRET, allowed = ALLOWED_USERS, events = [] }) {
  const runner = createGatewayRunner({
    brain,
    authorize: (source) => allowed.includes(source.userId),
    onEvent: (event) => events.push({ kind: event.kind, userId: event.source.userId })
  });
  const registry = createGatewayWebhookRegistry({ runner });
  registry.register({ platform: ECHO_PLATFORM, secret, decode: decodeEchoBody });
  return registry;
}
```

`echo` requires a signed timestamp within 300 seconds of the receiver's clock, in either direction; senders use `signTimestampedRequest(secret, body)`. Inside the window only the runner's in-memory message-id dedupe refuses a repeat, and a body with no string `messageId` is never refused as one. `replayWindowSec: 0` keeps the body-only scheme (a demo setting, never for production); any value that is not 0 or a finite number up to 86400 throws a `TypeError` at `register`. A pairing gate no longer lets `echo` skip pairing: pass `allowPlatforms: ["echo"]` (tests only) or pair the user.

An entry with an `adapter` answers `202 accepted` at once (`ackFirst` defaults to `true`) and runs the turn in the background, so a crash, deploy or serverless freeze after the 202 loses that message: there is no retry and no durable queue. Set `ackFirst: false` or put a durable queue in front. At `maxInFlight` background turns (default 256) the registry answers `503 overloaded` and the platform retries.

## Read more

- [Messaging gateway guide](../../docs/public-docs/integrations/channels/gateway.md): which piece to use for which job.
- Cookbooks [62 (signed webhook)](../../examples/cookbook/62-signed-webhook-agent/README.md), [63 (Slack and WhatsApp handlers)](../../examples/cookbook/63-slack-and-whatsapp-handlers/README.md), [64 (Telegram DM bot)](../../examples/cookbook/64-telegram-dm-bot/README.md) and [65 (pairing-gated bot)](../../examples/cookbook/65-pairing-gated-bot/README.md).
