---
"@omega/cli": patch
---

Changed: `omega code-worker chat` without `--json` prints one line on stderr when its command check refused a command. The line gives the reason for the first refused command, how many more there were and how to let them run. It names the program only where a rule names it, and shows no other part of the command, because that can hold a password. Before, only the model was told. Where a line is too long to be checked, no profile lets it run, and the refusal tells the model how to write a long text to a file in parts. The answer on stdout, the exit code and the `--json` output are as before.
