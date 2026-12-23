---
"@omega/cli": patch
---

Fixed: the hint of `omega mcp add` for a server command with its own `--options` now shows a line that works. It puts the `--` before the command, and on Windows in quotes, because PowerShell drops a bare `--` and the old hint led to the same error again. The example in `omega mcp list` uses the current folder on Windows, where `/tmp` does not exist.
