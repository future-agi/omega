---
"@omega/cli": patch
---

Fixed: on Windows, the commands `omega init` prints (the `cd` into the new project, the `omega init ... --sandbox none --force` re-run and the smaller starter's folder) now put a path or a value with a space in double quotes, so they work as pasted in cmd, PowerShell and Git Bash. Before, they were in single quotes, which cmd does not know: the printed `cd` failed with "The filename, directory name, or volume label syntax is incorrect", and the printed re-run failed too. A project on another drive gets `pushd`, which changes the drive in cmd as well. The `commands` list of `--json` and every other platform's output are unchanged.
