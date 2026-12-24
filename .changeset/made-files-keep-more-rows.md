---
"@omega/core": patch
---

Fixed: a table in a generated document keeps up to 500 rows and 20 columns, and a list up to 500 entries. Rows after the 40th and columns after the 8th were dropped without a word. A chart keeps up to 500 points instead of 60, and the PowerPoint export draws the sixth phase of a roadmap as the preview does.

Upgrade: nothing to do. Files you saved open as before.
