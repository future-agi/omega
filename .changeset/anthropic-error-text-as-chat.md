---
"@omega/core": patch
---

Fixed: an error of the Anthropic Messages route now reads as one of the Chat Completions route does. A header value or MCP token of the request that the server repeats in its error is shown as `[redacted]`, also in an error inside a stream and in an answer that is not valid JSON. The names of the API version and of beta features stay readable.
