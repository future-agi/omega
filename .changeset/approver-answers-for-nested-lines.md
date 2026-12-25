---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: a sandbox with `commandApproval` and a `commandApprover` runs a command line that is nested too deeply to be checked once the approver has said yes to it, also with a deny rule, a denylist or a protected path. What the check does see of such a line is still held to every rule. Where nobody can be asked, the refusal says to save the line as a script file and run that file.

Upgrade: nothing to change. The approval that `commandApprover` gets for such a line has the risk factor `nested_too_deep`: answer `false` to refuse every line that `@omega/core` could not check to its end. A sandbox with a `commandDenylist` or protected paths and no `commandApproval` asks nobody: it refuses the line, as since 1.10.1.
