---
"@omega/cli": patch
"@omega/core": minor
---

Changed: `omega chat` now says so when it raises or does not use the output limit you set with `--max-output-tokens` or `OMEGA_MAX_OUTPUT_TOKENS`. One line on stderr, or a message in the full screen, names the setting: a run with one message sends 2048 when you ask for less, and a chat that keeps reading messages sends your limit only through the gateway, where the full screen reads the variable but not the flag. The limit that is sent has not changed. With a ChatGPT sign-in, which takes no output limit, the chat answers without it.

Upgrade: nothing to do. A limit set with `baseMaxOutputTokens` on a `PidBudgetController` is left out in the same way on a service that takes none; in a fallback chain the members that take a limit still get it. One in `modelSettings.maxOutputTokens` is still refused before a request is sent. New in `@omega/core`: `takesNoOutputCap(provider)` tells whether no service it can reach takes an output limit.
