---
"@omega/core": minor
"@omega/cli": patch
---

Fixed: when the chat makes room in a full conversation through the Future AGI gateway and its first summary request fails, a second one no longer follows if the first may have reached the model. You could pay for both. It still follows at once when the gateway says that nothing was sent, or when the connection was refused. Otherwise the chat says that nothing was folded, keeps the whole conversation, and tries again after your next message. So the summary can come one message later than before although nothing was paid: when no connection could be made for another reason or with retries turned off, and when the first request is refused as too long or for missing credits. All other requests are as before: a rate limit is waited for.
