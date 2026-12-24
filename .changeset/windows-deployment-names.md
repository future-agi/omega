---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: on Windows a deployment is recognised when Omega is started as `omega.cmd`, `omega.exe` or `omega.ps1`, or from a path with backslashes, so it asks for approval as `omega deploy` does.

Upgrade: on Windows `classifyOmegaCommandRisk` in `@omega/core` returns `high` with `deployment_change` for these lines too. Nothing to change unless a policy relied on them being low risk.
