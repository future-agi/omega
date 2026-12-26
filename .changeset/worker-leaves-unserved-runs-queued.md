---
"@omega/cli": patch
---

Fixed: `omega worker` no longer fails a queued run for good when it has no provider for the run's model. It leaves the run in the queue for a worker that serves it, goes on with the other runs, and says on stderr what is missing and the command to start. With `--watch`, a later run for the same model is named, too, once it has waited a minute. The exit code stays 2 for a run it would have taken, `--json` lists such runs in `exit.waitingRunIds`, and the command that takes over a dead worker's run now names a provider when this worker has none for it.

Upgrade: such a run now ends `queued`, where it ended `failed`. Every worker without a provider for it exits 2 while it waits; if nobody will run it, end it with `omega runs cancel <id>`.
