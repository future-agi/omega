---
"@omega/core": patch
---

Fixed: when a person changes a command on its approval, the record of a managed agent run holds the command that ran. Before, the step named the command the agent had asked for, although the changed one ran, and a file written to a changed path was not kept as the run's file. The step says in `resultMeta.omegaApproval` that a person changed the call, what the agent had asked for and, when the host names the person, who it was. A call that a person answered in words says there that it did not run. The row of a running call names the changed command too.
