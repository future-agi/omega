---
"@omega/cli": patch
---

Fixed: `omega fleet schedule create --disabled` makes a schedule that is off, also on an `omega serve` server. There the option was left out, and the schedule ran at its next time. `omega fleet schedule list` now shows `enabled=false` for such a schedule. Other words for it, such as `--disabled=true`, `--disable`, `--paused` or `--enabled=false`, are refused with exit code 2, and nothing is created: write `--disabled` alone. When a server answers that the schedule runs all the same, the command says so and exits with 1.
