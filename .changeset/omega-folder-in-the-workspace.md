---
"@omega/cli": patch
---

Changed: when the workspace holds Omega's own settings (your home folder, or the folder `$OMEGA_HOME` names), the question before a command says that the command can change them. When the workspace is the `$OMEGA_HOME` folder itself, every command asks where someone can answer, no answer is remembered, and a command that changed a setting is reported after it ran. A file edit in that folder also asks each time, in auto-edit mode too. Every command asks too, where someone can answer, when the workspace holds the folder and the sandbox cannot protect it by itself, for example when `~/.omega` is a link. Scripts without a terminal and full access work as before.
