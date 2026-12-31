---
"@omega/studio": patch
"@omega/agent-server": patch
"@omega/cli": patch
---

Fixed: a run that waited in the queue and could not be started, for example because the worker was gone, is shown as failed with the reason, under `omega serve` as well and from every server on a shared run store. Before, reading such a run was itself answered with the error `run_failed`.
