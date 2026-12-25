---
"@omega/core": patch
---

Changed: `deny` and `requireApprovalFor` rules of a command policy, and the command and path rules of a sandbox, also read a line that is handed to PowerShell by PowerShell's own quotes and escape sign. On Windows, `createOmegaWorkerCommandApproval` reads a line with a backtick in both ways when the line does not name its shell, and the reason says when only PowerShell would run what a rule names. What an `allow` list covers, the risk rating and the default decision stay as they were.

Upgrade: if a line for Git Bash is refused or asked about for this reason, write `$(...)` instead of the backticks, or give the line with its shell: `bash -c '...'`.
