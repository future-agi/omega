---
"@omega/cli": patch
---

Fixed: when `.omega/scheduled-tasks.json` cannot be read, a script that runs `/schedule` gets the reason on stderr as well as on stdout. Line mode also shows the path of the folder without control characters, in this answer and in its welcome text.
