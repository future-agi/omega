---
"@omega/core": patch
"@omega/cli": patch
---

Changed: in a trusted folder `omega chat` asks before `tar -x`, `unzip -o` and `patch` when it can see that they would write over a file that git cannot give back, and names the files. `rsync` and `patch FILE` between folders of the project ask only then. What only tries or lists, such as `patch --dry-run`, `rsync --list-only` and `tar --test-label`, needs no question. Omega reads some command lines more exactly the way the shell does.

With nobody there to answer, as in `omega -p` or a script, such a command runs as before, and one line on stderr names the file; exit code and result stay the same.

Upgrade: nothing to do.
