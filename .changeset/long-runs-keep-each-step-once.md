---
"@omega/core": patch
"@omega/studio": patch
---

Fixed: a long workflow run keeps each finished step in memory once. Each checkpoint held its own copy of every step before it, so a run got slower with each step and used more memory than its server had: with steps that do almost nothing, 2,000 of them took 25 seconds and 1.4 GB in `app.runWorkflow`, and 10,000 did not end. They take under a second and 0.1 GB now, 10,000 take 3 seconds, and 100,000 take 24 seconds and 1 GB. What a checkpoint holds, and what it says as JSON, is the same.
