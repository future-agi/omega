---
"@omega/core": patch
"@omega/cli": patch
---

Changed: in `omega chat`, a command that hands a line to PowerShell, such as `powershell -Command ...` or `pwsh -c ...`, now asks first. In a script, where nobody can answer, it is refused, and the message names the way to allow it.

Upgrade: a script that needs such lines passes `--dangerously-allow-all-tools`, which approves every tool call: use it only where any command may run. A script can also run that part itself and give `omega chat` the output. `powershell < file`, and `pwsh -Version` in a line with a pipe, such as `pwsh -Version | cat`, now ask as well.
