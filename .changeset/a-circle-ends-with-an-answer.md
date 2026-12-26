---
"@omega/cli": patch
---

Fixed: when the model repeated the same step again and again, Omega stopped and the answer was empty. In the full-screen chat it said "omega did not accept the draft answer, so it was withheld", and in the line chat, `omega chat -p` and `omega web` nothing at all. Now the model says what is done, what came back and what is missing, and one line says that it is not finished. A script with `-p` or `--json` gets this answer where it got an empty one; the exit code stays 0.
