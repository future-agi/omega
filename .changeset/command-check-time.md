---
"@omega/core": patch
---

Fixed: the check of a command can no longer keep a chat busy without end. It stops after a fixed amount of work, and the line then counts as not checked to its end: a chat asks about it, and where nobody can be asked and a rule about commands or paths is in force, it is refused.

Changed: in a sandbox with a denylist or a protected path, some scripts of more than about 75,000 characters with many variables and loops, given as one command, are refused although 1.10.0 ran them.

Upgrade: nothing to change for most scripts. If a script gets this answer, save it as a file and run the file.
