---
"@omega/core": patch
---

Fixed: while `app.runWorkflow` is going on a `threadId`, a call on that thread from another process of the same Linux machine no longer runs its steps a second time, for example a card charge. It throws `WorkflowThreadBusyError` with reason `run_in_progress`. This starts with the run's first saved checkpoint: two calls that start together can still both run, and so can a second call during a run with `durability: "exit"`, or while a graph's entry node is a tool that works. Keep calling a thread from one process at a time. When the first process is gone, the next call takes the run over at once, as before. Nothing changes on macOS and Windows, between two machines, and for a run that goes in a worker thread.

Upgrade: catch `WorkflowThreadBusyError` from `@omega/core` where two processes on one machine can call the same thread, and call again after the other run has ended. The message for `run_in_progress` no longer says "in this process".
