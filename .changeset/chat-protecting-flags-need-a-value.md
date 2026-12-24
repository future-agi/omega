---
"@omega/cli": patch
---

Security: `omega chat` does not start when the word after `--sandbox-network`, `--sandbox-egress-allowlist` or `--permission-profile` starts with a single `-`. It ends with exit code 2 and says what the flag takes and how to write it.

Changed: when the value of `--token-budget`, `--cost-budget-usd`, `--max-output-tokens` or `--max-retries` cannot be used, as in `--token-budget -1`, the chat still runs without it as before, and one line on stderr now says that the flag is not in force. When one of these flags, or another that protects a session, has no value at all, the usage text ends with a line that says what the flag takes; the exit code and the `--json` answer stay as they were.

Upgrade: if a script stops with the new message, give the flag a value, for example `--sandbox-network off`, or leave the flag out.
