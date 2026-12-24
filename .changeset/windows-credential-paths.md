---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: on Windows a command that names a credential file with backslashes, or through `%USERPROFILE%`, `%APPDATA%` or `%OMEGA_HOME%`, is rated high risk like the same path with `/`.

Upgrade: on Windows `classifyHardenedCommandRisk` in `@omega/core` returns `high` for these lines too. Nothing to change unless a policy relied on them being low risk.
