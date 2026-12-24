---
"@omega/cli": patch
---

Changed: `omega chat` now says on stderr when it does not read a flag that is written `--flag=value`. 1.9.0 passed over these flags in that form without a word, and chat still does, so a script that has one runs as before: `--session=`, `--workspace=`, `--project=`, `--workspace-id=`, `--memory-store=`, `--session-store=`, `--brain-dir=`, `--context-store=`, `--context-repair-policy-record-store=`, `--atif-path=`, `--forged-tool-store=`, `--effort=` and `--reasoning-effort=`. The line names the two-word form, for example `--session <id>`, which chat reads.

These limits are not in force in the one-word form either, and the line says so: `--max-turns=`, `--max-retries=`, `--token-budget=`, `--cost-budget-usd=`, `--context-window=`, `--max-output-tokens=` and `--learning=off`. Write `--max-turns 5`. A switch takes no value: `--preaction-deny=true` protects nothing, and the line says to write `--preaction-deny`.

Upgrade: 1.9.0 passed over `--backend=<name>` and `--model=<id>` too, and answered with the saved backend and model. Now they count: the chat uses the ones named, or stops and says why that backend could not start. Remove the flag to get the saved ones back.

Changed: `omega chat --continue=<title>` opens the saved chat with that title or id when you start the full screen at a terminal without a prompt. If no chat has it, the full screen starts with a new chat and one line says so. Everywhere else, as in a script or beside a prompt, that form is passed over as in 1.9.0, now with a line on stderr. There, write `--continue "<title>"`.

Fixed: after `/resume` into another chat, the line that names the model a project's file picks for chat summaries is shown when that chat has not shown it yet.
