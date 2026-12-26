---
"@omega/cli": patch
---

Changed: a word in `OMEGA_SHELL_CONFINEMENT` that Omega does not know counts as `required`, and Omega says so at the start: `omega chat`, in the full screen too, `omega code-worker chat` and `repl`, and `omega web`. The same holds in the managed settings of a company for `sandbox.confineShell`. An unknown word in `sandbox.network` or in the `sandboxNetwork` of a permission profile counts as `allowlist` where hosts are named beside it, and as `none` where there are none. The start names the word and the file.

Upgrade: set the variable to `auto`, `required` or `off`, or unset it. With any other word, `1` or `true` for example, commands are refused on a computer that cannot confine them, such as Ubuntu 24.04 with its default settings; the line at the start names the word. Whoever writes the managed settings corrects the same words there, and sets `sandbox.network` and `sandboxNetwork` to `full`, `allowlist` or `none`: a computer that cannot enforce what an unknown word counts as refuses every command.
