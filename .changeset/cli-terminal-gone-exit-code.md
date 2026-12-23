---
"@omega/cli": patch
---

Fixed: a command whose terminal goes away while it still prints ends quietly with exit code 129, as it does on the hang-up signal, instead of an uncaught `write EIO` and exit code 1. This is for a command that the signal does not reach, for example one started by a script that ignores it: `omega chat -p "..." && next-step` does not go on to the next step after a reply that was cut off, and `omega doctor && next-step` does not after a report that nobody could read. A command that has already failed keeps its own exit code, and a reader that closes its pipe early (`omega help | head -2`) still ends the command with 0.
