---
"@omega/cli": patch
---

Fixed: when a chat is longer than the model can read at once, the chat now also names `/rewind`, which takes back a message that is too long. It no longer suggests a shorter message, because the long one stays in the chat and is sent again. `OMEGA_MODEL_RETRY=off` now holds in line mode and with `--json` too: a failed model call is not sent again, whatever `--max-retries` says.
