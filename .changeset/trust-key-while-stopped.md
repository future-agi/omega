---
"@omega/cli": patch
---

Fixed: when the full-screen chat was stopped from another window (`kill -STOP`) while it asked whether you trust the folder, a key typed at the shell in that time no longer answers the question, also on a slow machine. The card says "the chat was stopped: press it again", and the next press counts.
