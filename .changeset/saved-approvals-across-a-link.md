---
"@omega/cli": patch
---

Security: a saved approval of `omega run --review` belongs to the folder it was given in.

Upgrade: such an approval counts across a link in a folder you trust, in a worktree of a checkout you trust, and in a folder where you chatted through the same link with an earlier release. Elsewhere `omega run --review` asks once more, and where nobody can answer the call is refused; the message says that the approval was given for another folder. This also reaches a script that makes a new `.omega` link on every run: let it name the file with `--permission-store`, approve the call there with `omega permissions approve`, or trust the folder once with `omega permissions trust-directory trusted`.
