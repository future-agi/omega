---
"@omega/cli": patch
---

Changed: your yes to the question about a key in the environment now counts for scripts too. With a yes in the same Omega home, `omega chat` with piped input, a prompt argument, `--json` or in a CI run uses that key like a provider that you saved, and a line on stderr says so. `omega runs search --ai` and `omega society run` use it too. Without a yes, nothing changes: they do not use the key. `omega logout <provider>` and `/logout <provider>` take the yes back.

Fixed: `omega chat` does not ask whether to use a key from the environment when `~/.omega/connect.json` cannot be read, because a chat on that provider cannot start then.
