---
"@omega/cli": patch
---

Security: a saved approval of `omega run --review` belongs to the folder it was given in.

Upgrade: an approval that is still waiting from an earlier release, or that another computer gave, is used in a folder you trust. Elsewhere `omega run --review` asks again and says why: approve the call there with `omega permissions approve`, trust the folder with `omega permissions trust-directory trusted` at a terminal, or name the file with `--permission-store`, as a script can.
