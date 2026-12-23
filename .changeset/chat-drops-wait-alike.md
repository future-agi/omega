---
"@omega/core": minor
"@omega/cli": patch
---

Fixed: in the full-screen chat, a request whose connection the server closes before any of the answer is shown is now sent again over 8 to 10 seconds with every provider, so that a server that restarts does not cost the message. Before, an answer from OpenAI, Anthropic or Amazon Bedrock that had begun without any text was asked for again within 3.5 seconds at most. `--max-retries` still decides how often a request is sent again, 3 by default; a number above 3 now also holds when the connection drops after the reply's headers. In `@omega/core`, `connectionBackoff` has a new field for this, `includeCallerRule`: with `true`, a closed connection that your own `isAdditionalReplaySafe` lets through waits as long as one that Omega's rules let through.

Upgrade: nothing to change. `includeCallerRule` is `false` unless you set it, so a program that uses `connectionBackoff` together with its own `isAdditionalReplaySafe` keeps its waits.
