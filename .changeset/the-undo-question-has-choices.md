---
"@omega/cli": patch
---

Changed: when `/undo` asks first, its choices now stand below each other in the full-screen chat, and Up, Down, Enter and Esc are enough; 1, yes and no still answer, and 2 marks the choice that also takes back files changed since. "Yes" is marked, except when all of the files changed since your message: then "No" is marked, and Enter takes nothing back.
