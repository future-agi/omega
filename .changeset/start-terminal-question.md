---
"@omega/cli": patch
---

Fixed: the full-screen chat opens faster in a terminal that answers questions about itself. The last letter of the question for the background color was held back, so the terminal never answered it and every start waited 0.3 seconds.
