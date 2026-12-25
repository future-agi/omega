---
"@omega/cli": patch
---

Fixed: a bold word in a table of an answer stays whole and bold. A long cell beside it cut `**Wednesday**` in two and the stars showed. The line chat (`omega chat --no-tui`) now draws a table in columns, too, instead of its `|` signs. A command inside bold text, such as `/cost`, no longer shows its backticks.
