---
"@omega/cli": patch
---

Fixed: when a one-shot `omega chat "..."` fails, the line shows what the provider said, not its raw JSON, for Google, Mistral, AI21, Telnyx, NVIDIA and OpenRouter too. A model that the provider has retired (Groq "decommissioned", NVIDIA "end of life") now sends you to `omega models`.
