---
"@omega/core": patch
---

Fixed: a generated sheet leaves a cell empty when its formula cannot be calculated. It wrote a 0 there, a number that nobody gave.

Upgrade: nothing to do. Sheets you saved open as before.
