---
"@omega/cli": patch
---

Added: `omega chat --continue`, `--resume`, `--session <id>`, `--tui "<prompt>"` and a chat with a provider of your own show the input box at once, as a plain `omega chat` does. While a saved chat is opened, a line above the box names it. What you type in that time is sent into that chat. When `--continue` or `--resume` finds no such chat, it stays in the box. On Windows these starts are as before.
