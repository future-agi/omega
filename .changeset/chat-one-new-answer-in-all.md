---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: the full-screen chat asks at most once more for an answer that has begun, however it ends. An answer that went silent and an answer that was cut were counted apart, so one that failed both ways was asked for, and paid for, three times. A request that brings no answer is not counted: one that the provider refuses (a 429 or a 503) is still sent again up to `--max-retries`, and one that goes silent before any of its answer arrives is sent again once.

Fixed: for a run of your own, the `maxRetries` of `modelRetry` with `resendStreamCutAfterOutput` now also covers answers that go silent after some text.
