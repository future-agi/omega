---
"@omega/cli": patch
---

Fixed: the first letters of a command and Enter run the same command as in 1.9.0 again: `/la` runs `/last`, `/ma` runs `/map`, and `/de` fills in `/delegate`. New commands had taken over some of these letters. A new command now stands behind the older ones in the menu. `/pr` and `/state` used to open `/privacy` and `/statusline`: the menu now shows both, the first Enter fills in the new name, and the second Enter runs it.
