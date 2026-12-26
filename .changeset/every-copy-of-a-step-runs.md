---
"@omega/core": patch
---

Fixed: when a workflow starts one step several times, once per order for example, every copy of it runs. Under `omega serve`, and wherever a run keeps a tool journal, only the first copy of a tool step made its call; the others failed with "Durable tool step … is started", and so did the run. Agent steps whose copies made the same call at the same time failed the same way. Two equal orders both go out, because each copy counts for itself. When such a step asks a person first (`workflowInterrupt`), each copy asks its own question under a `resumeKey` of its own.

Upgrade: nothing to change. A run that an earlier version started goes on. When such a step of it had begun before the update, it stops and says so, because the earlier version kept one record for all copies: look at what was done, then start a new run for the rest.
