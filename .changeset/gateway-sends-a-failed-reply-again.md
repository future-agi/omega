---
"@omega/gateway": minor
"@omega/cli": patch
---

Fixed: a reply is no longer lost without a word when sending it fails. `omega gateway` dropped it and still printed `replied`, for example when the connection to Telegram had been closed while the bot waited for a lock. A send that fails because the connection was closed or never opened, or with a 429 or 5xx, is now tried three times in all, after short waits or the wait the platform asks for. A refusal is final. When the reply cannot be delivered, the console prints `gave up on message` with the reason instead of `replied`, and the message is kept as given up in `gateway-dedupe.json`. If the platform had accepted a reply but its answer was lost, the sender can get it twice.

This holds for every reply that `deliverStreaming`, the webhook registry and `createTelegramPoller` send; `retry` changes it. `GatewayRunner.finish` takes the reason of a failed delivery, and `GatewayDedupeStore.finish` a `gaveUp` flag. For a message handled with `confirms`, the `replied` event now comes when the reply was accepted. `onDispatchError` of the poller also reports a reply that could not be delivered. A Teams send whose connection fails before an answer is `retryable`.

Upgrade: nothing to change. To send a reply only once, pass `retry: { maxAttempts: 1 }`.
