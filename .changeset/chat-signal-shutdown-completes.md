---
"@omega/cli": patch
---

Fixed: the full-screen chat finishes its shutdown when it receives SIGTERM or SIGHUP, or when its terminal window is closed. The process ended at once, before the shutdown had stopped the chat's child processes and saved its last state. It now exits with code 143 after SIGTERM, and with 129 after SIGHUP or a closed terminal. `/cd` now waits up to 6 seconds for the old chat's commands to end, so one that ignores the first stop signal no longer runs on behind the new chat.
