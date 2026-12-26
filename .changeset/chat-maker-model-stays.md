---
"@omega/cli": patch
---

Fixed: in a full-screen chat on OpenRouter or the gateway, `/model openai/gpt-4o` keeps the chat on that provider, as line mode does. Before, the chat moved to OpenAI when a key for it was there. The same holds for the other makers that Omega can also reach directly (`anthropic/...`, `google/...`) when OpenRouter lists a model of theirs, for every `maker/model` name on the gateway, and on any provider for a name its model list shows. The value list after `/model ` writes the models of other providers as `openai:gpt-4o` in such a chat. The line after a switch names the provider when the chat moved to another one, as in `✓ model → gpt-4o on OpenAI`.

Upgrade: to move such a chat to another provider, type `/model openai:gpt-4o` or `/model openai gpt-4o`.
