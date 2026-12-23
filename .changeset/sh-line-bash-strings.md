---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: a command that `sh` runs, such as the command of a scheduled monitor, is asked about when it holds a `$'...'` string, unless `sh` is Bash on this Mac. Other shells read such a line differently.

**Upgrade:** a saved monitor with such a string stops on Linux and says what it needs. Create it again and confirm it once.
