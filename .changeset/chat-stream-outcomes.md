---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: a Chat Completions stream's `reasoning_content` or `reasoning` delta now arrives as a `model.stream.reasoning` event, as Anthropic thinking and Responses summaries do. In chat, a provider whose factory already retries (the gateway, a `vendor:model` route) is retried by the chat's own retry layer only, so each retry shows "reconnecting" instead of up to 7 silent resends. A reply the provider's content filter stopped now gets a notice, and a reply withdrawn at the output limit says so in plain words instead of showing `output_truncation`.
