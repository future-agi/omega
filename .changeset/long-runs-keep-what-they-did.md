---
"@omega/studio": patch
---

Fixed: in `omega serve` and `omega dev`, a workflow run whose result was too large to return ended failed with its steps and checkpoints gone. The failed run now keeps them, and its message names the last step, the last checkpoint and the fork that goes on from there. A fork of such a run can be returned and saved as well. Above about 512 million characters of JSON the full answer of a run is still an error, as before, but the run and its steps stay. A run that an earlier version ended this way shows its steps and checkpoints again and can be forked: they still stand in its event log.
