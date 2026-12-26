---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: in `omega chat`, `git clean -f` deletes only what git deletes by itself. Before, it also deleted whole folders that git does not know, which git leaves alone without `-d`. With `-d` a protected folder inside such a folder, such as `.ssh`, now stays. `git clean -n` shows exactly what the same command without `-n` deletes, and `git clean -i` asks first, like `-f`. With `-X`, with a pattern that starts with `!`, and in a line that Omega cannot read to its end, `git clean` is refused with a sentence that says why: there Omega cannot promise that protected files such as `.env` stay. Run it in a terminal of your own then. Under full access in a script, where nobody can be asked, `git clean -f` runs at once, as before.

Upgrade: nothing to do.
