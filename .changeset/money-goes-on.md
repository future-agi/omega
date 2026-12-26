---
"@omega/cli": patch
---

Fixed: when you open a chat again, the money at the bottom goes on from what this chat has cost so far. Before, it began at zero. A message that you stopped with Esc counts too; only what a message had cost when Omega itself was killed in the middle of it is missing.
