---
"@omega/cli": patch
---

Fixed: `omega chat` names the cause when a provider refuses the account. A GitHub account without a Copilot plan, a sign-in GitHub no longer accepts, a token in `GITHUB_TOKEN` that Copilot refuses, and a key that gets only "Forbidden" (Doubleword) each say what is wrong and what to do. When GitHub's rate limit is reached, the message says to wait a minute. The chat without the full screen (`--no-tui`) names them too, and the `--json` output of that chat keeps its form. A one-message chat in a pipe, or with `--json`, keeps what it prints on stdout too, and the new cause and fix are on stderr.
