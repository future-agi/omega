---
"@omega/cli": patch
---

Fixed: when the chat UI crashes, `omega chat` exits with code 1. It could exit with 0, so a script saw success. In full screen the reason is also printed on the normal screen after the chat closes, and the next step it names works from the shell: run `omega chat --no-tui` and type `/bug` there.
