---
"@omega/cli": patch
---

Fixed: when `omega chat -p` fails, the reason that it prints, also in its `--json` record, has `~` for a home folder again, as before 1.14.1: such output often ends in the log of a build machine.
