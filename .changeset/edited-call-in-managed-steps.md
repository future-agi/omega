---
"@omega/core": patch
---

Fixed: the finished step of a managed agent's tool call that a person changed while approving it now names the command that ran. Before, the step, its events and the file it was checked for were still the ones the model had asked for, so the record named a command that never ran, and a file the changed call wrote was not recorded at all. What the model asked for stays beside it as `resultMeta.approvalEdit.proposed`. Keys are hidden in both.

Upgrade: nothing to do. `actionHash` of such a step is still the hash of the call the approval was asked for, steps saved earlier read as before, and a call nobody changed gives the same step as before.
