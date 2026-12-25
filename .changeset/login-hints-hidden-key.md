---
"@omega/cli": patch
---

Changed: the hints and help for signing in no longer tell you to type an API key on the command line, where it stays in the shell's history and other users can see it. They name the hidden prompt (`omega login <vendor> --api-key`) or, for a script, `--key-stdin`, which reads the key from a pipe. `--key-stdin` now works for the Future AGI gateway as well: `omega login gateway --key-stdin`. `--key <value>` and `--api-key <key>` still work.
