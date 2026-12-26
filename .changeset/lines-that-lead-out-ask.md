---
"@omega/core": patch
"@omega/cli": patch
---

Changed: in a folder you trust, `omega chat` asks before a command line that leads out of the open folder, also when a variable, braces or a pattern makes the path, and when the command itself is a program outside the folder. Installed programs and everything inside the folder run as before. `omega web` refuses such a line, because it cannot ask.
