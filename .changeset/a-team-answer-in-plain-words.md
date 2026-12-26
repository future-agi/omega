---
"@omega/cli": patch
---

Changed: the answer after work with a team begins with the answer. In `omega chat` and `omega web` the runtime's "Verification notice" is no longer printed above it. When a helper did not finish, one sentence below the answer says so. `omega chat --json`, `omega serve` and the SDK give the notice as before, and `metadata.societyAnswerQualification` holds the whole record.
