---
"@omega/cli": patch
---

Changed: a chat on OpenRouter, DeepSeek, Google, xAI, a ChatGPT sign-in, a gateway or an address of your own (`ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL`, a provider you added) now also sends one system prompt for the whole conversation, so the vendor's prompt cache keeps the system prompt and most of the earlier messages from turn to turn. What changes from turn to turn is sent behind your message. After `/compact` or a rewind the system prompt is written anew. A Claude subscription sign-in and vendors such as Mistral and Groq keep the system prompt of each turn. The memory brief in the system prompt no longer states the time it was written.
