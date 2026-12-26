---
"@omega/cli": patch
---

Fixed: a `!` command that you stopped with Esc no longer stands below the input as "✓ done after 3s". When a `!` command ends, its row there goes away at once, because the chat shows what it printed or says that it was stopped.
