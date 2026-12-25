---
"@omega/cli": patch
"@omega/core": patch
---

Security: on Windows, the check of a command for protected files follows the ways in which Git Bash, cmd and PowerShell write a path more closely. A command for cmd is asked about where nobody can tell in advance which file it opens; and `type *` is refused in a folder that holds a protected file such as `.env`, since it reads that file too.

Upgrade: recommended on Windows. A command with a full path now gets the same answer as with the relative one: in a project with a protected `secrets` folder, `ls C:/work/app/*` is refused as `ls *` is, so name the files you want. A path through a share of your own computer is asked about: write it with its drive instead.
