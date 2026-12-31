---
"@omega/cli": patch
---

Fixed: `omega chat --tui` in a script, a pipe or CI now says in one line that it needs a terminal, and ends with exit code 1. Before, it crashed and still ended with exit code 0. `--tui` together with `--no-tui` or `--classic` is refused with exit code 2.
