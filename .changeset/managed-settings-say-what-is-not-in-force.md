---
"@omega/cli": patch
---

Added: `omega chat` says which keys of the managed settings are not in force, one line each with the file, on standard error or once in the full screen. Before, a key that Omega does not know, or one with a value of the wrong kind, was dropped without a word: `"deny": "terminal_exec"` instead of `"deny": ["terminal_exec"]`, `blockedServers`, or `"disableBypassMode": "true"`. The chat still starts, the other settings apply, and `--json` output is the same. `omega doctor` lists the same keys with the file they are in.
