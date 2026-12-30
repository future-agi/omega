---
"@omega/cli": patch
---

Security: `OMEGA_LOCAL_ONLY=1` now holds in `omega run`, `omega code-worker` and the other commands that send your words to a model, as it does in `omega chat`. A model that runs on another computer is refused before anything is sent, with exit code 2 in `omega run`. A file named with `--env-file` cannot turn the mode off.
