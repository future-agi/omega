---
"@omega/cli": patch
---

Fixed: the chat no longer asks about a line such as `echo hello > ~/note.txt && test "$(cat ~/note.txt)" = hello` where commands can write only inside the open folder: its first command cannot work there, and nothing behind `&&` runs then. A line of which a part runs anyway, such as `echo x > ../out.txt && cat a.txt; ls`, is asked about again.
