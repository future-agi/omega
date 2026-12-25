---
"@omega/core": patch
---

Fixed: a pie whose amounts are all zero or below is drawn by their sizes, for example a pie of costs. It was empty. A stacked bar or area chart without an amount above zero was empty too: its series now stand side by side, below zero. When only some amounts are below zero, a pie or a stacked chart cannot show them next to the others, and the dashboard now names how many are not in the picture. The data table under the chart holds every amount, as before. A pie with one slice is drawn as a full ring.

Upgrade: nothing to do. To see amounts below zero next to others, ask for a bar chart that is not stacked.
