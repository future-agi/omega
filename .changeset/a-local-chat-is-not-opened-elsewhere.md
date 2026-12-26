---
"@omega/cli": patch
---

Fixed: a chat that ran on a model of your own computer (Ollama, LM Studio, a server of your own) is not opened on a provider by itself. `--continue`, `--session` and `/resume` could go on with the default of new chats, and the next message took the whole chat there: when the local model was gone, when its last message had no answer, after `/cd`, and always in a script. Now such a chat goes on with its model. When it cannot, nothing is opened or sent, and Omega names two commands: one opens the chat where it ran, the other sends it to the provider. Omega cannot know where a chat ran that an earlier version saved; such a chat opens as before.

Upgrade: a script that opens such a chat with `--continue` or `--session` goes on with the model on your computer, and no longer with the default provider. To have the provider answer, name it in the command: `--backend <provider>`. When the model on your computer cannot be used, the script ends with an error.
