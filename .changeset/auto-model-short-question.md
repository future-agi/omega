---
"@omega/cli": patch
---

Fixed: with `--model auto` and `/model auto`, a short question stays with the provider that answers the chat's other questions, and it no longer goes to a model that makes pictures, video or speech. Apart from that, the model inside a provider is chosen as before.

Upgrade: if you use a second key for short questions on purpose, name its provider with `--backend <provider>` or `/model <provider>/<model>`.
