---
"@omega/cli": patch
"@omega/studio": minor
---
Changed: `omega serve`, `omega dev` and `omega studio` now name a model that the managed model policy refuses when they start, not only when a run uses it. For each refused model the project registers they print one line with the policy's words, also after a reload. The server starts and serves everything else as before. Without a model policy nothing is printed.
