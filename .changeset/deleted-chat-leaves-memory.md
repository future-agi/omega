---
"@omega/cli": patch
---

Fixed: `/delete confirm` now also takes out of memory what Omega had kept of the chat: what was said in it, the tasks noted in it and what was made of them. This also holds for other windows that have the same chat open, and for an answer that was under way. What you asked Omega to remember stays, and the receipt says how many things that are. In the `--json` receipt, `memoryPreserved` is now `false` when something was taken out, and `memory` says how much.
