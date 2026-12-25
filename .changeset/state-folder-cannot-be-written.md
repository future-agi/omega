---
"@omega/cli": patch
---

Fixed: `omega chat` answers again in a trusted folder whose `.omega` cannot be read or is a file, and when Omega cannot write its own folder it says so.

One line on stderr at the start names the folder, the cause and the command that repairs it, for example for a `~/.omega` that belongs to root after one start with sudo. The line about a chat that cannot be saved names the folder instead of a lock file, gives the repair too, and goes to stderr in a script, so stdout holds only the answer. `omega doctor` shows both folders when they cannot be written.
