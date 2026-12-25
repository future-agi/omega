---
"@omega/cli": patch
---

Fixed: `/history` no longer shows a note that Omega wrote to the model as your words. Rows such as `[tool convergence guard] …`, the steps of `/goal run` and `/plan run`, and the text a new chat carries over are now labelled `note from Omega (turn 1)` instead of `user (turn 1)`, also in sessions saved by earlier versions and in `/history <query>` and `/history --all <query>`. In `--json` their `role` stays `user` and they have `"note": true`. A message you sent while a turn was running shows only your own words. A message of yours that only looks like such a note, for example `[browser bug] the page is blank`, is no longer hidden when you reopen the session.
