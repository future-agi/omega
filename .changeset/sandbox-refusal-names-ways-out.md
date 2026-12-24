---
"@omega/core": patch
---

Changed: when a sandbox with `commandApproval` refuses a line because its risk is above the limit, and nobody can be asked, the message now says how to let the line run: set `commandApproval.autoApproveMaxRisk` to the level that the line needs, or approve it with a `commandApprover`. It also says that an `allow` rule does not lift this limit. For a `critical` line it names the approver alone. The same lines are refused as before.

Upgrade: nothing to change for lines that run. Since 1.9.1, a sandbox with `commandApproval` also refuses a line that assigns the output of a high-risk command to a variable, such as `v=$(node -p "require('./package.json').version")`. In other places of a line, as in `echo $(node -p 1+1)`, it refused such a command before, too. To let these lines run, set `commandApproval.autoApproveMaxRisk` to `"high"`, which also lets every other high-risk line run, or answer for single lines in a `commandApprover`. An `allow` rule does not lift this limit.
