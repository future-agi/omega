---
"@omega/core": patch
---

Fixed: on Windows, a `git`, `ssh` or `Get-Credential` command of the `shell` tool that wants a password no longer waits in a window until its time is up. It ends at once and says what a person has to do. Saved sign-ins, keys without a password and what the host itself sets for `GIT_TERMINAL_PROMPT`, `GCM_INTERACTIVE` and `SSH_ASKPASS` work as before.
