---
"@omega/cli": patch
---

Fixed: `omega chat --tui` in a script, a pipe or CI crashed with "Raw mode is not supported" and still exited 0, so CI saw success. Without a terminal on standard input it now says on standard error that the full screen needs one, sends nothing and exits 1; with `--json` it also prints `{"ok":false,"error":"..."}`.
