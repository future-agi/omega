---
"@omega/cli": patch
---

Changed: `/cost`, `/context`, `/status` and `/mode` answer in plain words. `/cost` says what the chat and the last message used, in one row for each model instead of one for each request. `/context` says how much context is left, what fills it, and what makes room. `/status` says in ten rows at most which model answers, what Omega may do, where you are, what the chat has cost and what runs. `/mode` in the line chat (`--no-tui`) lists the four levels, each with what it asks about. A script (`--json`, `-p` or a pipe) and a chat with `/verbose` on get every row as before.
