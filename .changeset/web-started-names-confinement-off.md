---
"@omega/core": minor
"@omega/cli": patch
---

Security: `omega web --confine-shell off` (or `OMEGA_SHELL_CONFINEMENT=off`) refuses a line that changes which file a program's name starts or which settings a program loads, as `omega chat` asks about it there. Other lines run or are refused as before: `export PATH=./node_modules/.bin:$PATH && eslint src` runs, like the same setting in front of the command. With `export`, the line has to write out the path and each program; a line that takes one of them from another variable is refused, because it does not show what starts.

Changed: where `omega web` names `--confine-shell off` as a way out, it now says what that switches off.

Added: `rateUnattendedLine` in `@omega/core`, which rates a command line that nobody can be asked about: `rateUnattendedLine(() => classifyHardenedCommandRisk({ command }))`. It rates like `rateAskedLine`, except for a line that sets `PATH` first and writes out the setting and every program (`export PATH=… && eslint src`): that is rated like the same setting in front of the command.

Upgrade: write the path of a setup line in the `export` itself, and each program by its name, for example `export PATH="$PWD/node_modules/.bin:$PATH"; npm test` or `export PATH=./node_modules/.bin:$PATH && eslint src`. For a program of the project's own, write its path (`./bin/build`). Any other refused line runs from a script of the project (`sh ./build.sh`), and `omega chat` runs the line itself after a yes. Where a kernel sandbox holds the shell, as on macOS and on Linux with Landlock and user namespaces, none of these lines is refused for this reason: leave out `--confine-shell off` there. On Linux without user namespaces, as on a stock Ubuntu 24.04, keep it: without it every command is refused. `omega doctor sandbox` says what the host has.
