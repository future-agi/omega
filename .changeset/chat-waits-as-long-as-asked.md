---
"@omega/cli": patch
---

Changed: when a provider limits the rate and its answer names a time to wait (such as `Retry-After`), a one-shot `omega chat` now waits that long before each retry, at most 60 seconds per wait, so a script can take longer to fail than in 1.9.0. When the provider asks for more than 60 seconds, the command ends at once. With `--max-retries 0` it makes one request and never waits.
