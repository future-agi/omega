---
"@omega/cli": patch
---

Added: `/tasks` and `/task <id>` say when a background agent waits because its provider asks for a pause, and when it tries again. `/tasks --json` has it as `providerWait`. Agents on the same provider, model and account wait together; an agent on another one is asked at once.
