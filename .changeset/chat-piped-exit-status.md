---
"@omega/cli": minor
---

Changed: when turns of a piped `omega chat` fail, one line on standard error now names them, for example `omega chat: turn 2 of 3 failed.` Later turns still run. The exit status stays as it was in every session that got at least one answer: 1 when the last turn failed and no `/exit` follows it, else 0. When no turn was answered, the command now exits 1 also if the input ends with `/exit`. `--json` sessions still exit 1 when any turn failed.

Upgrade: a script that pipes prompts and a final `/exit` into `omega chat` now gets status 1 when every turn failed. To go on regardless, ignore the status, for example with `|| true`.
