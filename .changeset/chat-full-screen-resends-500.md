---
"@omega/cli": patch
---

Fixed: the full-screen chat sends a request again after an HTTP 500, or after an answer that ended before its first word, on every provider, up to `--max-retries`, as line mode does. Only Bedrock did that; OpenRouter, Anthropic and the other API-key routes failed the message at once.
