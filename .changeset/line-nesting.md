---
"@omega/core": patch
---

Changed: a command line with nine or more levels of `$(…)`, `<(…)` or `${…}` in one another counts as not checked to its end where a rule about commands or a protected path is in force; under a deny rule eight levels of `$(…)` or `<(…)` are enough. A chat always has such a rule. With a person at the terminal it asks each time, as before. A chat with full access, a script and a sandbox where nobody can answer refuse the line, and the answer says to save it as a script file and run that file, or to split it. A sandbox of your own with a deny rule, a denylist or a forbidden path refuses nine or more levels also when your `commandApprover` says yes. A command monitor with such a line is not scheduled, also where a person could confirm it before: save the line as a script file and let the monitor run that file.

Fixed: the command check reads long variable names, a redirect inside `${…}` and the end word of a here-document as the shell does.

Upgrade: nothing to do for most scripts. `@omega/core` has no changed exports. If a script gets this answer, save the line as a script file and run that file, or split it into shorter commands.
