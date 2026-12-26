# Slack and WhatsApp handlers on one server

## What it does

A support bot for two chat platforms on one server. It receives Slack Events API callbacks and WhatsApp Cloud API webhooks, checks each platform's signature, answers the setup handshakes, runs an agent, and posts the answer back through that platform's send API.

## Run it with no key

```bash
omega hub run slack-and-whatsapp
```

Without the Omega command line, in this folder:

```bash
npm install
node main.mjs
```

The webhooks are signed and delivered in-process, a scripted model plays the agent, and the platform APIs are a fake `fetch` that records what would have been sent to slack.com and graph.facebook.com. Nothing leaves your machine.

It prints:

```text
slack url_verification      200 {"challenge":"3eZbrw1aBm2rZgRNFdxV"}
slack dm                    202 {"ok":true,"status":"accepted"}
slack retry                 202 {"ok":true,"status":"accepted"}
slack own bot message       200 {"ok":true,"ignored":true}
slack stranger              202 {"ok":true,"status":"accepted"}
slack stale timestamp       401 {"ok":false,"reason":"invalid_signature"}
whatsapp verify             200 1158201444
whatsapp verify wrong token 403 {"ok":false,"reason":"challenge_failed"}
whatsapp text               202 {"ok":true,"status":"accepted"}
whatsapp status receipt     200 {"ok":true,"ignored":true}
whatsapp bad signature      401 {"ok":false,"reason":"invalid_signature"}
sent -> https://slack.com/api/chat.postMessage {"channel":"D0DEMO","text":"On it: \"checkout is returning 502s\". The on-call engineer ha...
sent -> https://graph.facebook.com/v25.0/15550001111/messages {"messaging_product":"whatsapp","recipient_type":"individual","to":"1555123...
gateway: slack received U0ALICE
gateway: slack replied U0ALICE
gateway: slack received U0ALICE
gateway: slack duplicate U0ALICE
gateway: slack received U0MALLORY
gateway: slack denied U0MALLORY
gateway: whatsapp received 15551234567
gateway: whatsapp replied 15551234567
model calls: 2
```

Every message is answered `202 accepted` before its turn runs, so the answer does not say what became of it. The `gateway:` lines do: the retry is a `duplicate`, the stranger is `denied`, and only the two allowed messages were `replied`. The demo waits for each turn with `registry.settled()` before the next request; a server does not need to.

## Run it with your key

```bash
export OPENAI_API_KEY=...
omega hub run slack-and-whatsapp --live openai:gpt-6-luna
```

The agent runs on your model: two calls, one per platform message. The platform APIs stay fake; to call the real ones, replace the fake `fetch` and add your platform tokens.

## How it works

- The adapters come from `@future-agi/omega-gateway`: a decoder, a signature check and a sender per platform, plus Slack's `url_verification` and Meta's `hub.challenge`.
- `main.mjs` mounts them on a `node:http` server and shows each outcome: good signature, bad signature, replayed event, handshake.
- The registry answers first and runs the turn in the background. A crash or deploy before the turn ends loses that message, since the platform will not retry it; set `ackFirst: false` on an entry, or put a durable queue in front, if you cannot lose one. A failed send is logged with `console.error` unless you pass `onDeliveryError`.
- Teaching version with more detail: cookbook recipe 63 in the Omega repository.

## Make it yours

- Put your real signing secrets and tokens in the environment, remove the fake `fetch` and expose the server on a public HTTPS URL.
- Change the agent's instructions and tools in `main.mjs`.

After a change, run the test and record the demo again:

```bash
omega hub check slack-and-whatsapp --record
```
