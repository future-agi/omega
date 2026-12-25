---
"@omega/core": patch
"@omega/cli": patch
---

Changed: when a command line goes past a limit of the command check and nobody can be asked, `omega chat` says which limit it is and how to write the line so that it runs in a script.

Fixed: the chat draws the screen and reads keys while a long command line is checked.

Upgrade: nothing to do for most scripts. `@omega/core` has no changed exports. If a script gets this answer for a loop over hundreds of folders, split the loop, or put each folder change in brackets, `(cd folder && command)`. An approval rule does not cover such a line.
