---
"@omega/core": patch
---

Fixed: the command check reads a line in two ways where the end of a `${…}`, a `$[…]`, a `$'…'` or a here-document in it is not beyond doubt, and a rule that either reading meets counts.

Changed: such a line with more than about 1,500 commands, or with very many words, counts as not checked to its end. The chat asks about it. Where nobody can be asked and a rule about commands or paths is in force, it is refused, and the answer says how to run it. A command monitor with such a line is not scheduled either.

Upgrade: nothing to do for most scripts. `@omega/core` has no changed exports. If a script gets this answer, save the line as a script file and run that file, or split it into shorter commands.
