---
"@omega/cli": patch
---

Security: skills and saved approval rules of another folder are used only when that is your own choice.

Upgrade: `/skills` names the skills that wait for you; trust the folder with `omega permissions trust-directory trusted` to use them. A link you made yourself goes on as before. So do skills that a git worktree links from the project it belongs to, when you trust that project; in a worktree of a submodule, or of a repository made with `--separate-git-dir`, trust the folder once. Where "Always allow" covers this session only, one line says so.
