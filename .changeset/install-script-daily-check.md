---
"@omega/cli": minor
---

Added: a copy that you install new with `scripts/install-remote.sh` looks once a day for a newer version, and the open chat names it. The installer says so and names the way to turn it off: `omega update --daily-check off`, or `--no-daily-check` when you install. The look is one request to the place the copy came from. It downloads and installs nothing, never runs in CI or without a terminal, and stays off when update checks or automatic updates are turned off. A copy you already have does not look by itself; `omega update` offers it there in one line.
