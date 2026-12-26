---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: after a command or a change, an answer is on the screen while it is written. Before, it came only when its check was over: a long answer stood there after a minute or two, and until then the chat said "thinking". The line below says "checking the answer" with the seconds, and when the second look finds something, that line comes below the answer. This holds in the full-screen chat, in the line chat and on the page of `omega web`; scripts (`-p`, `--json`, `/api/chat`) get the same as before. Where Omega first opens a page that it made and looks at it, the answer still comes after that look.
