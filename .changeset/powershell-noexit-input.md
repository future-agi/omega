---
"@omega/core": patch
"@omega/cli": patch
---

Changed: in `omega chat`, a PowerShell script started with `-NoExit` now asks first when the line also gives PowerShell input, as in `cat list.txt | pwsh -NoExit -File build.ps1`. PowerShell stays open after the script and runs that input as commands. Without `-NoExit` nothing changes.

Upgrade: a script that needs such a line drops `-NoExit`, or runs that part itself and gives `omega chat` the output.
