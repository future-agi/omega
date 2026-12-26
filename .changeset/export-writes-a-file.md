---
"@omega/cli": patch
---

Changed: `/export` saves the chat as a file in the open folder and says its name, such as `chat-2026-12-26-1541.md`. The menu had said "Save this chat as a file", but without a name the whole chat was printed into the chat. `/export notes.md` takes your own name, as before. Keys in the chat are hidden in the file, as they are on the screen, and an answer that you stopped stands there without Omega's own list of its steps. In a script and with `--json` the text is printed as before.
