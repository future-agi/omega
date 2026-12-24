---
"@omega/core": minor
"@omega/cli": patch
---

Added: `LocalSandbox.describeShellWrites()` says where the kernel lets a command write: the fields `writeConfinement`, `mechanism`, `writableRoots` and `kernelRules` of `describeConfinement().shell`. On Linux it does not look at the mount namespace, which starts programs.

Changed: on Linux, a chat whose workspace does not hold `~/.omega` finds out faster whether its commands could write there. `omega chat -p` without a command ends 0.32 seconds after the last reply instead of 0.39 (median of 15 runs on one machine). The answer is the same.
