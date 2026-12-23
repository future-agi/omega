---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: one-shot runs such as `omega chat -p` now work with a ChatGPT login. The token budget controller these runs use put an output cap on every request, and the ChatGPT route refuses capped requests, so each run ended before its first request was sent. The controller now leaves its cap out on a route that declares `honorsMaxOutputTokens: false`. When you set `OMEGA_MAX_OUTPUT_TOKENS` or `--max-output-tokens`, `omega chat` answers there too and says once that the limit is not used: on stderr for a single question and for piped input, as a message in the full screen. With an API key the limit is sent as before.

Upgrade: nothing to do. A limit set with `baseMaxOutputTokens` on a `PidBudgetController` is left out in the same way; one in `modelSettings.maxOutputTokens` is still refused before a request is sent.
