---
"@omega/core": minor
"@omega/cli": patch
---

Fixed: a command is no longer refused or asked about because a protected name only stands in it. One that leaves the path out (`find . -name .git -prune -o -type f -print`, `grep -rn TODO . --exclude-dir=.git`, `tar --exclude=.env`), lists or tests names (`ls *`, `find . -name '.env*'`, `[ -f .env ]`), or prints or searches for the name (`echo .env >> .gitignore`, a commit message, a comment) runs. A command that reads such a file is refused as before.

Upgrade: nothing to change, unless your own code builds a `ShellLineVerdict`, the answer of `guardShellCommand`. It has the new required field `notPassedOver`: write the words of the command there, with an empty string for each word that the command leaves out. A sandbox policy with `forbiddenPaths` or `forbiddenNames` answers these commands in the same new way; no option brings the old answer back.
