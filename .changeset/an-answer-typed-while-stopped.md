---
"@omega/cli": patch
---

Fixed: in `omega chat --no-tui`, an answer that you type while Omega is stopped with Ctrl+Z no longer answers its open question. After `fg` the question is written again and waits for a new answer.
