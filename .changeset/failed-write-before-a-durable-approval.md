---
"@omega/agent-harness": patch
---

Fixed: an agent session with durable approvals can wait for a person after a write of the same turn has failed. It stopped with `Durable approvals could not suspend: earlier calls of this turn have unknown effects`. The failed write is not tried again when the session goes on; the model reads the same failure.
