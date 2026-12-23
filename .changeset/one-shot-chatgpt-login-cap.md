---
"@omega/core": patch
"@omega/cli": patch
---

Changed: with a ChatGPT sign-in, which takes no output limit, `omega chat` now says so when you set `OMEGA_MAX_OUTPUT_TOKENS` or `--max-output-tokens`. As in 1.9.1 and 1.9.2 it leaves the limit out and answers. One line names the setting: on stderr for a single question and for piped input, as a message in the full screen. With an API key the limit is sent as before.

Upgrade: nothing to do. A limit set with `baseMaxOutputTokens` on a `PidBudgetController` is left out in the same way; one in `modelSettings.maxOutputTokens` is still refused before a request is sent.
