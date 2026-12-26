---
"@omega/cli": patch
---

Changed: when the project's memory cannot be opened, `omega chat` says so in one line on stderr that names the folder and the reason, for example because `.omega` or a file in it belongs to another user after one start with `sudo`, or because a file is where the folder should be. When the folder that holds the memory's key cannot be opened, the line says so and names that folder. `omega run`, `omega serve` and the other commands that take `--memory-store` say it too. The memory is then not used until the next start, and nothing in it is changed: no new key is made. As before, `omega serve` ends when it cannot open the other files it keeps in `.omega`.

Upgrade: nothing to do.
