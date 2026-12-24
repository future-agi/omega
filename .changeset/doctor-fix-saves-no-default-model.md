---
"@omega/cli": patch
---

Fixed: `omega doctor --fix` no longer saves Omega's default model when it repairs a chat set to the offline `echo` model. It saved the default of that day in `.omega/chat.config.json`, so a newer default never applied there, and it replaced a model you had set for that provider in `~/.omega/config.json`. It now saves only the provider. It still saves the default when `~/.omega/config.json` has `echo` or a model for another provider, which would otherwise apply.
