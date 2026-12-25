---
"@omega/cli": patch
---

Fixed: the line chat (`omega chat --no-tui`) at a terminal no longer prints the receipts of Omega's own tools, the "slow path" row, "Details withheld." and the status row after a failed message. `/verbose on` prints them, and piped output, `-p` and `--json` are unchanged.
