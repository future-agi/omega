---
"@omega/cli": patch
---

Fixed: cancelling a best-of background task (`/background coder --tries 2 <task>`), with `/cancel-task` or with Ctrl-C on the approval card of an attempt, no longer deletes the files its attempts had written. Each attempt's changes are saved as a patch before its checkout is removed, and the checkout stays if no patch can be written. The receipt and `/task <id>` name every patch, and point to an attempt that had already finished, which `/merge-task` still takes. The receipt says that the worktree is released only when no checkout of a stopped attempt is left. With `--json` both list the attempts in a new field `attempts`. No further attempt starts after the cancel.
