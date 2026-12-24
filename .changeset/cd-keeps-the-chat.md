---
"@omega/cli": patch
---

Fixed: `/cd` into a folder where the provider this chat runs on cannot be used no longer ends the chat. It stays where it is and says what is missing and what to do. After a switch to another provider with `/model`, `/cd` goes on with that one, not with the `--backend` of the launch. When the provider connects to another address in the new folder, `/cd` asks first. The questions about a project's providers also name the headers its file sends, not their values.
