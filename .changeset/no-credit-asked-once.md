---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: `omega chat` asks a provider once when it answers that the account has no credit or quota left, and says so at once, in the full screen, in line mode, with `--json` and in a society. A fallback model is taken at once. A rate limit that passes, also Gemini's limit per minute, is still sent again after a wait. `--retry-window` waits for such a limit, not for an account without credit.

Upgrade: nothing to change. `ModelProviderHttpError.refused` is now also `false` for a 429 whose text says that a billing hard limit is reached or the credit balance is too low, so a retry wrapper does not send that request again.
