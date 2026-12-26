---
"@omega/cli": patch
---

Changed: when `OMEGA_MAX_OUTPUT_TOKENS` holds a value that `omega chat` cannot use, such as `abc` or `8k`, the chat still runs without that limit as before, and one line on stderr now says that it is not in force and what it takes.
