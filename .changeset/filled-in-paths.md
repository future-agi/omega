---
"@omega/core": minor
"@omega/cli": patch
---

Changed: `omega chat` asks about a path outside the workspace, and `omega web` refuses it, also where the shell fills in a part of the path. The card names the path as the command gets it and offers once or deny. Paths inside the workspace, and in the temp directory that the sandbox makes for its commands (`$TMPDIR`), run without a question, as before. In `@omega/core`, `inspectCommand` of a local sandbox tells these words in the new optional field `filledIn` when it is called with `{ filledIn: true }` as its third argument.

Upgrade: a script that has `omega chat` or `omega web` run a command with such a path outside the workspace is now refused it, as it is for the same path written out. Copy the file into the workspace first, or run that command in the script itself. An approval gate of your own that judges paths can ask for `filledIn` too; other callers of `inspectCommand` get the same answer as before.
