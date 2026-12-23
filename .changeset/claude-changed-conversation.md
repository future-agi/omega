---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: a turn with Claude Opus 5.6, Sonnet 5.6 or Fable 5.2 no longer ends with "The block is bound to a different conversation" when the tools, the instructions or the history change while the model works, for example after it loads more tools. On Anthropic's own API, Omega now asks for the thinking that no longer fits to be left out. On other addresses that speak Anthropic's own format (Vertex AI, gateways) and on Amazon Bedrock, Omega sends the call once more without it, as one of the retries that `--max-retries` allows.
