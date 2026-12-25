---
"@omega/core": patch
---

Fixed: on Windows and macOS, a command policy that denies what no allow rule covers also denies a deeply nested line, or one that would change a deployment, when only the plain name of a program in it is asked about (`git.exe push --force` as `git push --force`).
