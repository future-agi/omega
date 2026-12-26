---
"@omega/core": patch
---

Changed: an option that has no effect where it stands gives one warning instead of silence. An app option among the options of one run (`spendBudget`, `approveTool`, `maxTurns`), or a run option beside `run` in `runAgent` (`signal`, `sessionId`, `history`), is not applied, and the process prints one warning that names it and the place where it works, unless `run` holds the same option with the same value. The same warning comes for a `tool()` with `parameters`, the field of other libraries, and no `inputSchema`, because the model sees such a tool without arguments.

Upgrade: programs of `@omega/core` run as before. A program that gets a warning with the code `OMEGA_OPTION_IGNORED` had an option without effect: move the option to the place the warning names.
