---
"@omega/cli": patch
---

Added: `omega chat` says in one line at the start, and again in `/status`, when a key from the environment or a key file is used instead of the saved default account. It is the line `omega auth status` already prints: it names the variable or the file and never shows any part of a key. The line follows the route in use, so it also appears with `--model auto` and `--model openai/gpt-4o`, and it comes and goes with `/model` and with a failover that is taken back.
