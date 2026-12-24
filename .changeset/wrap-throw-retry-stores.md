---
"@omega/core": patch
---

Fixed: with a `journal`, a tool call whose `wrapToolCall` hook threw before the tool ran can be tried again by a second run, as intended since 1.9.0. Omega's own journal stores refused that second try, and the run stopped with "cannot replace failed with started". When two runs try at once, one gets the call and the other is refused, so the tool does not run twice. If the call continues a tool that paused the run, its pause is kept, and the next run continues it there. A call that 1.9.0 recorded this way still stops the run.
