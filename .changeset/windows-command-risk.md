---
"@omega/core": patch
"@omega/cli": patch
---

Changed: on Windows the risk rating knows the Windows commands. A delete (`del`, `rd /s`, `Remove-Item`) is high risk, `format C:` is critical, and a line given to `cmd` or PowerShell is asked about in `omega chat` and refused in `omega web`, as `sh -c` is. PowerShell with a script file (`powershell -File build.ps1`), its version or its help still runs as before. A program named with its ending (`git.exe`, `npx.cmd`) is rated like the plain name. Linux and macOS ratings are the same as before.

Upgrade: on Windows, `classifyOmegaCommandRisk` and `classifyHardenedCommandRisk` in `@omega/core` can return a higher level for these commands. A policy with `autoApproveMaxRisk` then asks where it did not, and one with only an `allow` list asks about `del`, `rd /s` and `format C:` where it answered `denied`, as it does for `rm -rf`. A sandbox still refuses them unless its `commandApprover`, or with `ask: "approveTool"` the run's `approveTool`, says yes. Raise `autoApproveMaxRisk` only if such lines may run without a person's yes.
