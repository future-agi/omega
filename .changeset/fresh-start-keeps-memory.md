---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: a run that got stuck and started fresh went on with the agent's instructions only while its context was still small. The recalled memory and the skill instructions in its system prompt were missing from then on. A fresh start now keeps the run's whole system prompt.
Fixed: a memory that was erased or corrected while a run was going, for example with `/forget`, could be sent to the model again after such a fresh start. The run now looks up whether the memories it recalled are still stored as they were, and recalls again when one of them is not.
