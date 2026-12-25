---
"@omega/core": patch
"@omega/cli": patch
---

Changed: on Windows a command is rated the same under every name of its program: `git.exe push` and `npm.cmd install` ask first, as `git push` and `npm install` do. `node.exe build.js`, `npm.cmd test` and `git.exe status` run without a question, as before. A rule that denies a program or asks about it holds for those names too. A rule that allows a program still holds only for the name as it is written, and the refusal of a worker command names the rule to add (`npm.cmd`). A worker command policy (`createOmegaWorkerCommandApproval`) that denies such a command because no allow rule covers it still denies it, and does not ask. On Windows and macOS upper and lower case make no difference to such rules, or to a protected folder that does not exist yet.

Upgrade: a script on Windows that has `omega chat` run a command such as `git.exe push` is now refused it, as it is for `git push`. The script can run that part itself, or pass `--dangerously-allow-all-tools`, which approves every tool call: use it only where any command may run.
