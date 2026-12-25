---
"@omega/cli": patch
---

Fixed: when the sandbox refuses a tool call that you approved, such as moving a file from outside the workspace, the card no longer says that you were not asked. It says that a rule refused the call and that an approval cannot change it.
