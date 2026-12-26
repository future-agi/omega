---
"@omega/cli": patch
---

Changed: while you are at the chat, a loop or a choice whose commands only show something runs without a question, as these commands do one by one, for example `for f in package.json Makefile; do if [ -f "$f" ]; then sed -n '1,80p' "$f"; fi; done`. Omega puts each word into the loop and judges every command by itself; when one of them asks, the line asks. A question about such a line names the command it is about, for example "this address is on this computer (localhost)".
