---
"@omega/cli": patch
---

Fixed: `omega chat --model=x` picks the model, as `--model x` does. The same holds for every chat flag that takes a value. Several of them, such as `--backend=`, `--continue=` and `--max-turns=`, were accepted and then ignored.

Fixed: after `/resume` into another chat, the line that names the model a project's file picks for chat summaries is shown when that chat has not shown it yet.
