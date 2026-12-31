---
"@omega/core": minor
"@omega/agent-harness": minor
"@omega/cli": patch
---

Changed: a test run inside a pipe or a longer command line clears the verify gate, so an agent that ran `pytest 2>&1 | tail -20` or `npm test && echo ok` after its last change is no longer asked to run its tests again. A single-agent harness run and a one-shot `omega chat` read such a line the same way. The line is parsed, and a check in it counts only when the check itself passed: the line cannot end with 0 otherwise (`&&`, `set -o pipefail`, `exit ${PIPESTATUS[0]}`, a printed `exit: 0`), or the runner's own closing summary shows it and the pipe cannot have cut a failure away. The exit code of `tail` proves nothing. A harness run also counts Go, Cargo, Vitest and Jest runs, and a line that only looks at files or commits them no longer asks for the tests again.

One-shot `omega chat` runs are stricter in three cases: a failed run is not taken for a pass behind `| sed`, `| awk`, `| grep ok` or `| head`, a change after the tests in the same line (`pytest && sed -i ...`) keeps the gate closed, and the last summary of a shell script behind a pipe is not taken for its result. `readShellLineStatus` in `@omega/core` answers the same questions about any shell line.
