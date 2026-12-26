---
"@omega/cli": patch
---

Changed: a long change to a file in your folder no longer has to be opened before you can allow it. The question says how much there is, for example "Omega wants to write src/new.ts, 59 lines. The first 9:", "Yes" counts at once, and "Show all 59 lines" opens the rest. This holds in a folder you trust, for a file that `/undo` can give back, and while Omega has read nothing from outside the folder in this chat. On Windows you open a long change first, as before.
