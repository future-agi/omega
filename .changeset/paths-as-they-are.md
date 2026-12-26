---
"@omega/cli": patch
---

Fixed: a path stands on the screen as it is. The chat wrote the home of every person as `~`, also in a command and in code: `cat /home/operator/app/config.yml` on a server read `cat ~/app/config.yml`, and whoever copied it ran something else. Paths such as `~/.omega/models.json` stood there as `[redacted-local-path]`. What leaves the screen for a log, a report or another computer is masked as before.
