---
"@omega/cli": patch
---

Fixed: a rule in the managed settings or in a permission profile that denies or asks about `terminal_exec` now also holds for `shell`, and the other way round. Both tools run a command line, and a chat gives the model the one or the other.

Upgrade: a rule that you wrote for only one of the two tools now denies or asks about the other one as well. If that is too much, name the commands (`"shell:curl*"`) in place of the whole tool. Where nobody can answer, as in a script with `omega chat -p`, a command that a rule asks about is refused.
