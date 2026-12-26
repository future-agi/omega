---
"@omega/studio": patch
---

Fixed: in `omega serve` and `omega dev`, a list of runs no longer reads every streamed word of the runs it shows. Each row carries its run's record (steps, calls, cost), and to work that out the server read the run's whole event log, where nearly all events are the pieces of the models' answers.
