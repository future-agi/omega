---
"@omega/cli": patch
---

Fixed: a best-of background task that you started again with `/resume-task` or `/continue-task` stops when you cancel it. Omega said that it was cancelled, but its run went on and could ask for more approvals. This holds for `/cancel-task` and for Ctrl-C on its approval card. Its changes are saved as a patch, which `/task <id>` names. Ctrl-C on the card of an attempt that you started again by itself stops that attempt.
