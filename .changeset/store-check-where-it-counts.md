---
"@omega/cli": patch
---

Changed: a chat that ends asks whether its commands could write `~/.omega` only where the answer counts: where compiled files of Omega's program lie there, or where this chat would make the folder for them. With `NODE_DISABLE_COMPILE_CACHE=1` and no such folder, `omega chat -p` ends 0.29 seconds after the last reply instead of 0.40 (median of 15 runs on one Linux machine).
