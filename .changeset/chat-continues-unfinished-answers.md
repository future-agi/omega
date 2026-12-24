---
"@omega/cli": minor
---

Added: in the full-screen `omega chat`, when you ask for work and the answer says that steps are still open, one line says so and tells you to send `continue`. With `"autoContinue": true` in the chat config, or `OMEGA_TUI_AUTO_CONTINUE=on`, the chat goes on by itself, once at most. Questions and requests for a plan are left alone.

Upgrade: nothing to change. An answer starts no further model call unless you turn this on.
