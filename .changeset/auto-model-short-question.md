---
"@omega/cli": patch
---

Fixed: with `--model auto` and `/model auto`, a short question stays with the provider that answers the chat's other questions, and it no longer goes to a model that makes pictures, video or speech. The new default models do not change which provider gets your other questions.

Upgrade: you see this change if you have keys for two providers, such as Anthropic and DeepSeek: a short question no longer goes to the other provider by itself. To use that provider, name it with `--backend <provider>` or `/model <provider>/<model>`.
