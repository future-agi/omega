---
"@omega/core": patch
---

Fixed: a chart reads an amount with a decimal comma as it was written: "1.200,50" is 1200.5 and "12,5" is 12.5. They became 1.2005 and 125, and nothing said so. One such amount decides for the whole chart: "3.400" beside it is 3400.

Upgrade: nothing to change. A chart or dashboard that was made before keeps its wrong numbers. If your amounts are written with a decimal comma, compare it with them and have it made again.
