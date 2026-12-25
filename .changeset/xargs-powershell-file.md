---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: `xargs pwsh -File build.ps1` runs without a question again, as it did in 1.9.0. PowerShell hands the words from `xargs` to the script as its arguments.
