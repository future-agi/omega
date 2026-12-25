---
"@omega/studio": patch
---

Fixed: the notice a served app sends when a run ends never said what the run used. Its `usage` was always null, so a page that adds the notices up showed 0 model calls and 0 tokens for every app. It now has the model calls and the tokens of the run, from its start until the notice, also for a run that failed, was stopped or was continued, and in a callback for a run that waits. It stays null when they are not known, for example for a Python agent.

Upgrade: if you read `usage`, a run that was continued sends more than one notice. Each has the run's total until then, so do not add them up: keep the one with the highest `run.attempt`, and of one attempt the end, not the wait.
