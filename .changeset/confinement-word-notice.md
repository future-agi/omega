---
"@omega/cli": patch
---

Fixed: a mistyped word in `OMEGA_SHELL_CONFINEMENT`, such as `requried`, no longer goes unnoticed. `omega chat`, `omega code-worker chat` and `repl`, and `omega web` write one line to stderr that names the variable, the words it takes (`auto`, `required`, `off`) and the mode that is used. What runs, the exit code and the standard output stay the same.
