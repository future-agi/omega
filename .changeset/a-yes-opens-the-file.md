---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: where Omega keeps commands inside the open folder, a yes to a command that writes a file outside it now holds. The card names each file that it opens, for `npm test > ~/notes/test.log`, `cp a.txt ../b.txt` or `curl -o ~/Downloads/page.html …`, and your yes opens exactly these files for exactly this run. Before, the command failed all the same.

Changed: there, Omega no longer asks about `sed -i` on a file outside the folder, because no yes could let it work, and says so. For files that a command needs only in between, the agent now hears from the start that commands have a folder of their own, `$TMPDIR`; Omega asks about a write to `/tmp` only when the same line comes a second time. In a folder you trust, a line that you type with `!` in front writes the files outside that it names, without a question.

Upgrade: nothing to do.
