---
"@omega/core": patch
"@omega/cli": patch
---

Added: `OMEGA_MODEL_MAX_RETRY_AFTER_MS` sets how long a retry waits when a provider names a time (`Retry-After`), up to a day. Without it that stays a minute. Fixed: a very large `maxRetryAfterMs` sent the call again at once instead of waiting, and a provider that was wrapped again lost its own limit.
