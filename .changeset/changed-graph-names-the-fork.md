---
"@omega/studio": patch
"@omega/cli": patch
---

Fixed: under `omega serve` and `omega dev`, answering or continuing a run whose workflow has changed since is still refused with 409, but the message now names the request that works: a fork of its last checkpoint with `allowGraphChange` and `acknowledgeDrift`. Before, it named a switch that these routes refuse. When the run's entry is no longer in the project, the message says that instead.
