---
"@omega/core": patch
---

Fixed: simulations, optimizations, durable runs, societies that record their phases (`phaseTrace`) and command subagents with no parent run have a top span in exported traces too. Their spans named a parent that was never sent.

Upgrade: nothing to do. A dashboard that counts top spans now counts these runs too. A failed one has the message `run failed`; its error text is sent only with content capture on, redacted and cut.
