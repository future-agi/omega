---
"@omega/core": minor
"@omega/cli": patch
---

Fixed: `/sandbox`, `/permissions` and `describeConfinement()` now say what holds the protected paths on Linux. With Landlock alone a program that a command starts can read `.ssh` and `.env`, and can change `.git`, which is found after the command; the report said that the kernel holds them. With a mount namespace it cannot change one that is there, unless that is a link, and the home directory's credential stores are hidden. On macOS it is not measured whether a link can be replaced, and the report says so. The new field `shell.policyLayers` says it for each part of the policy; `shell.policyEnforcement` keeps its values for scripts that read it.

What the sandbox does is unchanged.
