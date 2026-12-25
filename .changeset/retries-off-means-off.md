---
"@omega/cli": patch
---

Fixed: with `OMEGA_MODEL_RETRY=off`, `omega chat` and `omega code-worker` send each request once. The chat without the full screen, `-p` and `--json` still sent a refused request three more times, and the code worker went on for up to ten minutes. A team of agents starts no further round for a member whose request failed. The switch holds whatever `--max-retries`, `--retry-window` or `--model-retries` says. After a rate limit the chat names `/retry`, which asks again.
