---
"@omega/cli": patch
---

Changed: the full-screen `/diff` also shows new files that git does not track yet, at most 200 of them and 8 MB; a line says how many were left out and why. `/review --uncommitted`, `/code-review --uncommitted` and `/security-review --uncommitted` cover tracked changes, as before. A line now says how many new files are not in the review; `git add -N <file>` puts one in. With `-p`, with `--json` and in a script that line is on stderr.

Upgrade: nothing to do.
