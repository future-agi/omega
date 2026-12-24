---
"@omega/core": minor
"@omega/cli": minor
---

Fixed: `omega plugins add <dir> --yes` in a build script, without a terminal or with `CI` set, means what it meant in 1.9.0. The plugin's MCP servers run without limits, in the folder where `omega` starts, also on a computer without a sandbox. One line on stderr says so and names `--confine`, which turns the limits on.

A server whose manifest lists `network` or says `"confine": true` keeps the limits it asks for. So does every plugin under managed `sandbox.confineMcp`, one that a model's tool call adds, and one whose files you said No to.

Changed: at a terminal, `omega plugins add` says at once when a server will not start on this computer, and prints the command that allows it. `omega plugins add` takes `--unconfined` too, with the meaning it has for `omega plugins enable`. In a script, chat names a plugin server that it did not start on stderr, no longer between the answer's lines on stdout; `--json` keeps it in the startup notes as well.

Added: a plugin's record in `@omega/core` has `addedByScript`, the state of the files that a script added.

Upgrade: in a script, a plugin server whose manifest lists `network` or says `"confine": true` now runs with those limits, where 1.9.0 ignored both. On a computer without a sandbox it does not start: add `--unconfined` to `omega plugins add` to allow it there. `"confine": false` in the manifest takes the limits away. A build job that has a terminal and no `CI` variable counts as a person: set `CI=true`.
