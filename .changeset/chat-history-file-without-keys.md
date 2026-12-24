---
"@omega/cli": patch
---

Changed: where a key is masked in `~/.omega/chat-input-history.jsonl`, the file from which `↑` and Ctrl-R recall lines of earlier chats, and in the saved copy of an unsent message, `[key left out]` stands now. Words with the shape of a key are masked too; paths, commit ids, web addresses and a digest behind the name of an image, as in `nginx@sha256:...`, stay. In the running chat `↑` still recalls the whole line. In a later chat a line with the mark is not sent until you put the key there or take the mark out; `/login <name>`, `/secret <name>` and `/mcp key <name>` ask for the key instead. `chat.inputHistory.maskSecrets: false` still keeps every line of the history file as typed.
