---
"@omega/cli": patch
---

Added: `/restart` starts Omega again in the same terminal and opens the same chat, with its model and settings. When a
newer version is installed while a chat is open, by `omega update` in another window or by npm, the chat says so once:
"Omega 1.12.4 is installed. /restart uses it, this chat goes on." It does not say it in the middle of an answer, and
scripts see nothing of it. Full access goes along only when the chat was started with it.
