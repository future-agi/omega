---
"@omega/cli": patch
---
Fixed: a chat on Amazon Bedrock now sends a request again after an HTTP 500, or an answer cut before any of it was shown, up to `--max-retries`, as the chat help says.
