---
"@omega/cli": patch
---

Fixed: when the provider refuses a sign-in or key in `omega chat --no-tui` or with piped input, the failed turn now says so and names `/login` and `omega chat --continue`. Before, it printed "Turn failed" and suggested previewing a retry, which could not help.
