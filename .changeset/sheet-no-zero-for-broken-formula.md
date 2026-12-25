---
"@omega/core": patch
---

Fixed: a generated sheet leaves a cell empty when its formula cannot be calculated, and the line under the table names the cell and the reason. It wrote a 0 there, a number that nobody gave, and nothing said so. A formula that needs such a cell stays empty too. A sum over it is kept, and the line says that the sum leaves the cell out.

Upgrade: nothing to change. In a sheet that was made before, look at every 0 that you did not expect: it can stand for a formula that failed, and sums and products made with it are wrong too. Have such a sheet made again.
