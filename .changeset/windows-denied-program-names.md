---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: on Windows a `commandDenylist` rule for a program, and a deny or ask rule of a command approval policy, also cover the program named with its ending, its folder or in capitals (`rm.exe`, `RM.CMD`, `C:\tools\rm.exe` for `rm`). A deny or ask rule of an approval policy also reads the program behind `start` and `winpty` (`start "build" rm.exe a.txt`); `commandDenylist` does not. Allow rules still match only the name as written.

Upgrade: nothing to change in `@omega/core` policies. On Windows a deny or ask rule written as `rm.exe` keeps working and now covers `rm` too. A rule that holds a folder, such as `C:\tools\rm.exe`, still covers only the program written that way, and a `re:` rule is used as you wrote it.
