---
"@omega/core": patch
---

Changed: `deny` and `requireApprovalFor` rules of a command policy, and the command and path rules of a sandbox, read a line that is handed to PowerShell statement by statement, with PowerShell's own quotes and escape sign. On Windows and on a Mac, the case of a program's name does not matter in such a line, as in every other. On Windows, `createOmegaWorkerCommandApproval` reads a line that names no shell in this way too when it is written like one for PowerShell, and the reason says when only PowerShell would run what a rule names. What an `allow` list covers, the risk rating and the default decision stay as they were.

Upgrade: if a line for Git Bash is refused or asked about for this reason, give it with its shell: `bash -c '...'`. For a line with backticks, `$(...)` in their place does as well.
