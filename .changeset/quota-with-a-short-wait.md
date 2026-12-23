---
"@omega/core": patch
"@omega/cli": patch
---

Changed: `omega chat` sends a message once when a 429 says "You exceeded your current quota" and names a quota per day, also when the answer asks for a short wait. When such an answer names no quota per day and asks to wait five minutes or less, as Gemini does for its limit per minute, `ModelProviderHttpError.refused` is now `true`, as for any other rate limit: the request is sent again after the wait when that is a minute or less (`maxRetryAfterMs`). An answer that also has a code such as `insufficient_quota` is still not sent again.

Upgrade: a provider from `createProviderFromModel`, or a retry wrapper that uses `isRefusedModelRequest`, now waits and sends the request again after such a short wait. `retry: false` or `OMEGA_MODEL_RETRY=off` sends a refused request once. In `omega chat`, send the message again when the quota per day is back.
