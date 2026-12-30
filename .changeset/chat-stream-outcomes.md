---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: a Chat Completions stream's `reasoning_content` or `reasoning` delta now arrives as a `model.stream.reasoning` event, as Anthropic thinking and Responses summaries do. In chat, a reply the provider's content filter stopped now gets a notice.
