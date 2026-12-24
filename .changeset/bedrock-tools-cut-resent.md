---
"@omega/core": patch
---
Fixed: a call to a Claude model on Amazon Bedrock that offers tools is sent again when its connection drops before the answer starts, like a call without tools and like the other models. Before, the prompt-cache mark at the end of the tool list was taken for a tool that Bedrock runs itself, and the run failed at once.

Upgrade: nothing to change. Such a call can now be sent up to `modelRetry.maxRetries` times again; `modelRetry: false` sends it once.
