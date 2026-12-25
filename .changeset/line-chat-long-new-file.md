---
"@omega/cli": patch
---

Fixed: in the line chat (`omega chat --no-tui`) a `y` writes a new or changed file of more than 20 lines. Before, that `y` silently counted as a no, and Omega said that you had declined. The question now shows the whole change up to 200 lines. Of a longer one it says how many lines there are, and `v` shows all of them and asks again.
