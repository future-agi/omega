---
"@omega/cli": patch
---

Fixed: after you stop a turn, the next request tells the model that the turn was not finished. Before, it said that the turn had no answer or no output, also when an answer was on your screen.
