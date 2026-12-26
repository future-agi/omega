---
"@omega/cli": patch
---

Fixed: an unknown command now ends with the one command to type when the word is common in other tools or inside a chat. `omega start` says `To start chatting, type: omega chat` (it suggested `omega store`), and the same goes for a question without a command, `ask`, `config`, `key`, a provider name such as `openai`, a model name, a flag without a command, a folder, an agent file, and a chat command such as `/model` or `/quit`. A name that is only far off, such as `ls`, no longer gets a guess. An unknown command followed by `--help` now also says what to do next. The line still starts with `Unknown command: <word>` and the exit code is still 1.
