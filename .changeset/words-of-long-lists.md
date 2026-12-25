---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: a command that names its program or subcommand in braces is rated by the words the braces make, however many there are. Long data in quotes is rated without a size error also when its text has prices, stars or brackets in it.

Upgrade: nothing to change. `@omega/core` rates such commands the same way in `createOmegaWorkerCommandApproval` and in its sandboxes.
