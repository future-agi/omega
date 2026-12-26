---
"@omega/core": patch
---

Fixed: a table in a generated document keeps up to 500 rows and 20 columns, and a list up to 500 entries. Rows after the 40th and columns after the 8th were left out, and nothing said so. A chart keeps up to 500 points instead of 60, and the PowerPoint export draws the sixth phase of a roadmap as the preview does.

Upgrade: nothing to change. A document or chart that was made before from more data than that is not complete. Count its rows, and have it made again.
