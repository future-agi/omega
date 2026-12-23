---
"@omega/cli": patch
---

Fixed: `omega provider add <name>` without a key names a command that works in PowerShell and cmd; it printed a `printf` line for a Unix shell on every system. It also takes `--key=<value>`, `--api-key <value>` and a word with the shape of a key typed after the name, and says so when `--key-stdin` waits for a key at a terminal.
