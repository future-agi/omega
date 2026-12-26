---
"@omega/cli": patch
---

Fixed: `omega trace get` says `not run, a person answered instead` for a tool call that a person answered at its approval, with words or with a result of their own. It said `ok`, as for a call that ran. `--json` prints the events as they were recorded, as before.
